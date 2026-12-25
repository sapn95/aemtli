import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger, sizes, logFormat, gatewayName, errorOutline } from '../src/log.mjs';
import { blank, redact } from '../src/redact.mjs';
import { startGateway } from '../src/gateway/server.mjs';
import { spawnChild } from '../src/gateway/child.mjs';
import { createModelProxy } from '../src/proxy/model-proxy.mjs';
import { startServer } from '../src/web/server.mjs';
import { startNotifyServer } from '../src/web/notify.mjs';
import { serveStdio } from '../src/mcp/stdio.mjs';
import { runJob } from '../src/run/job.mjs';

const AT = '2026-12-12T10:00:00.000Z';

/** A real logger that keeps its lines; `events()` parses them. */
function capture(component = 'test', fields = {}) {
  const lines = [];
  const log = createLogger({ component, fields, write: line => lines.push(line), now: () => new Date(AT) });
  return { log, lines, events: () => lines.map(line => JSON.parse(line)), text: () => lines.join('') };
}

// What a secret looks like, built from parts so that neither this file nor a
// secret scan holds one. The plain ones have no shape a pattern could know:
// they stay out of a line only because nothing writes them into one.
const PAT = `ghp_${'a1B2'.repeat(9)}`;
const BEARER = `tok-${'z9'.repeat(12)}`;
const PASSWORD = `pw-${'k4'.repeat(6)}`;
const QUERY = `q-${'m7'.repeat(8)}`;
const KEY = `sk-ant-api03-${'c3'.repeat(14)}`;
const PLAIN = 'Zahnarzt am Dienstag in der Example_Praxis, Raum 12';
const SECRETS = { PAT, BEARER, PASSWORD, QUERY, KEY, PLAIN };

/** Fails if any of the secrets is in what was logged, and says which. */
function assertClean(text, secrets = SECRETS) {
  for (const [name, secret] of Object.entries(secrets)) assert.ok(!text.includes(secret), `${name} is in the log: ${text.slice(0, 2000)}`);
}

test('a line is JSON with the time, the level, the component and the message first', () => {
  const { log, lines, events } = capture('gateway', { gateway: 'epost' });
  log('call read_thing', { tool: 'read_thing', ms: 12 });
  assert.equal(lines[0], `{"time":"${AT}","level":"info","component":"gateway","message":"call read_thing","gateway":"epost","tool":"read_thing","ms":12}\n`);
  log('slow', { level: 'warn' });
  log('several\n  lines');
  log('no such level', { level: 'loud' });
  assert.deepEqual(events().slice(1).map(e => [e.level, e.message]), [['warn', 'slow'], ['info', 'several | lines'], ['info', 'no such level']]);
  assert.ok(lines.every(line => line.endsWith('\n') && line.indexOf('\n') === line.length - 1), 'one line each');
});

test('an error keeps its message, its code and where it was thrown', () => {
  const { log, events } = capture();
  const cause = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:8080'), { code: 'ECONNREFUSED' });
  log('could not reach it', { error: new TypeError('fetch failed', { cause }) });
  log('upstream', { level: 'warn', error: Object.assign(new Error('answered 503'), { status: 503 }) });
  log('thrown as text', { error: 'just a string' });
  log('an error in place of the fields', new Error('bare'));
  const [first, second, third, fourth] = events();
  assert.equal(first.level, 'error', 'an error makes the line one unless the caller says otherwise');
  assert.deepEqual({ name: first.error.name, message: first.error.message, code: first.error.code, cause: first.error.cause },
    { name: 'TypeError', message: 'fetch failed', code: 'ECONNREFUSED', cause: 'connect ECONNREFUSED 10.0.0.1:8080' });
  assert.match(first.error.stack, /^\s+at /, 'the frames, without the message a second time');
  assert.ok(!first.error.stack.includes('fetch failed'));
  assert.equal(second.level, 'warn');
  assert.equal(second.error.code, 503);
  assert.equal(third.error, 'just a string');
  assert.equal(third.level, 'error');
  assert.equal(fourth.error.message, 'bare');
});

test('a field that is a secret by its name is blanked, and what a caller handed on is reduced to names and a size', () => {
  const { log, events, text } = capture();
  log('settings', {
    adminToken: PAT, 'x-api-key': KEY, Authorization: `Bearer ${BEARER}`, cookie: `session=${PASSWORD}`, password: PASSWORD,
    tokens: { total: 120 }, tokenFile: '/secrets/token/token',
    arguments: { to: PLAIN, amount: 12 }, body: PLAIN, params: [PLAIN],
    nested: { deeper: { client_secret: PASSWORD, list: [{ api_key: KEY }] } },
  });
  const [e] = events();
  assertClean(text());
  assert.equal(e.adminToken, '[blanked]');
  assert.deepEqual(e.tokens, { total: 120 }, 'a count of tokens is not a token');
  assert.equal(e.tokenFile, '/secrets/token/token', 'nor is the path of a file');
  assert.deepEqual(e.arguments, { names: ['to', 'amount'], bytes: Buffer.byteLength(JSON.stringify({ to: PLAIN, amount: 12 })) });
  assert.deepEqual(e.body, { bytes: Buffer.byteLength(PLAIN) });
  assert.deepEqual(e.nested, { deeper: { client_secret: '[blanked]', list: [{ api_key: '[blanked]' }] } });
  assert.deepEqual(sizes({ a: 1 }), { names: ['a'], bytes: 7 });
  assert.deepEqual(sizes(undefined), { bytes: 0 });
});

test('an error that says several lines gives its frames only, also when a line of it reads like one', () => {
  const { stack } = errorOutline(new Error('could not file the letter\n    at Example_Street 5, 3000 Example_Town'));
  assert.ok(!stack.includes('Example_Street'), stack);
  assert.match(stack, /^\s+at .*log\.test\.mjs/, 'where it was thrown is still there');
  // An error whose words were changed after it was made: the stack does not
  // hold them, and the frames are picked out of all of it.
  const changed = new Error('first');
  assert.match(changed.stack, /^Error: first\n/);
  changed.message = 'x'.repeat(5000);
  assert.match(errorOutline(changed).stack, /^\s+at .*log\.test\.mjs/);
});

test('a string is searched for what looks like a credential, and an error code is left alone', () => {
  const { log, events, text } = capture();
  // The address with a password in it, in parts: a scan would take it for one.
  const withLogin = `https://${['user', PASSWORD].join(':')}@example.com/path`;
  log(`GET ${withLogin} and https://example.com/cb?code=${QUERY}&state=1`);
  log('header', { said: `authorization: Bearer ${BEARER}`, other: `sent bearer ${BEARER} along`, pat: `using ${PAT} now`, kv: `password=${PASSWORD} user=me`, key: `the key ${KEY}` });
  log('refused', { error: Object.assign(new Error(`connect failed for token=${QUERY}`), { code: 'ECONNREFUSED' }) });
  assertClean(text());
  const [first, second, third] = events();
  assert.equal(first.message, 'GET https://[blanked]@example.com/path and https://example.com/cb?[blanked]');
  assert.match(second.kv, /user=me/);
  assert.equal(third.error.code, 'ECONNREFUSED', 'a code says what the error was');
  assert.equal(blank('code=ECONNREFUSED status code: 503'), 'code=ECONNREFUSED status code: 503');
  assert.equal(redact('code=abc'), 'code=[blanked]', 'a pod log a model reads loses that too');
  assert.equal(blank('x'.repeat(5000)).length, 2001, 'and a long value is cut');
});

test('a credential goes whole: a password with an @ in it, a value in quotes with spaces in it', () => {
  // The addresses in parts again.
  const login = (scheme, user, password, host) => `${scheme}://${[user, password].join(':')}@${host}`;
  const mailbox = ['me', 'example.org'].join('@');
  assert.equal(blank(`GET ${login('https', 'user', [PASSWORD, QUERY].join('@'), 'example.com')}/path`), 'GET https://[blanked]@example.com/path');
  assert.equal(blank(`to ${login('smtp', mailbox, PASSWORD, 'mail.example.com:587')} now`), 'to smtp://[blanked]@mail.example.com:587 now');
  assert.equal(blank(`clone https://${PAT}@example.com/repo.git`), 'clone https://[blanked]@example.com/repo.git', 'a token alone before the @');
  const after = `https://example.com/people/${mailbox} and https://example.com/#${mailbox}`;
  assert.equal(blank(after), after, 'an @ after the host is no login');

  const phrase = `${PASSWORD} and, ${QUERY}; more`;
  assert.equal(blank(`{"password": "${phrase}", "user": "me"}`), '{"password": "[blanked]", "user": "me"}');
  assert.equal(blank(`secret: '${phrase}' user=me`), "secret: '[blanked]' user=me");
  assert.equal(blank(`token="${PASSWORD}\\" ${QUERY}" user=me`), 'token="[blanked]" user=me', 'past a quote that is escaped');
  assert.equal(blank(`password="${phrase}\nnext line`), 'password="[blanked]"\nnext line', 'a quote that is never closed ends with its line');
  assert.equal(blank(`run --password "${phrase}" --verbose`), 'run --password "[blanked]" --verbose');
  assert.equal(blank(`password=${PASSWORD} user=me, token=${QUERY}&state=1 password=""`), 'password=[blanked] user=me, token=[blanked]&state=1 password=""', 'without quotes it ends as before');
  assert.equal(redact(`{"api_key": "${phrase}"}`), '{"api_key": "[blanked]"}', 'in a pod log a model reads as well');

  // A long text is cut before it is searched, and that cut does not go
  // through a word: here it would fall on the @, and with the cookie before
  // it blanked, the password would be shown whole.
  const before = `https://${['user', PASSWORD].join(':')}`;
  const long = `set-cookie: ${'c'.repeat(400 - 13 - before.length)}\n${before}@example.com/api and more`;
  assert.equal(long.indexOf('@'), 400);
  assert.equal(blank(long, 100), 'set-cookie: [blanked]\n…');
  assert.equal(blank(`long ${'y'.repeat(9000)}`, 100), `long ${'y'.repeat(95)}…`, 'a word longer than all that is kept is cut where it is');
});

test('blanking costs time in step with the text: a long word, a row of dashes, spaces or flags is read once', () => {
  // Each of these took seconds before, and twice the text four or eight
  // times as long: every part of the run was read to its end again. A pod
  // writes such a line when a stranger sends it one, and the cluster server
  // answers nothing while it blanks.
  const slow = {
    'a word of dots': 'a.'.repeat(50_000),
    'a row of dashes': '-'.repeat(100_000),
    'one flag after the other': '--key'.repeat(1200),
    // The same row, long and with a dot behind it, so that no flag in it has a
    // value: a name without a bound would be read to the end of the run from
    // each of them. The short row stays first: its time grew with the cube,
    // and a pattern that does so again would take hours on this one.
    'a long row of flags without a value': `${'--key'.repeat(40_000)}.`,
    'flags that hold nothing': '--abcdefgh'.repeat(20_000),
    'spaces after a header': `authorization:${' '.repeat(100_000)}`,
    'a word of many eyJ': `eyJ${'a'.repeat(11)}-`.repeat(13_000),
  };
  const timed = (what, text, fn) => {
    const began = process.hrtime.bigint();
    const out = fn(text);
    const ms = Number(process.hrtime.bigint() - began) / 1e6;
    assert.ok(ms < 1000, `${what}: ${Math.round(ms)} ms for ${text.length} characters`);
    return out;
  };
  for (const [what, text] of Object.entries(slow)) {
    // What stands behind the run is still found.
    const out = timed(what, `${text} token=${QUERY}`, redact);
    assert.ok(out.endsWith('[blanked]') && !out.includes(QUERY), `${what}: ${out.slice(-40)}`);
  }
  // A value of a log line is cut to 8000 characters before it is searched,
  // and that was enough for a quarter of a minute.
  timed('one flag after the other, as a log field', '--key'.repeat(1600), blank);
});

test('the patterns that read a run once blank what they did before', () => {
  const login = (scheme, host) => `${scheme}://${['user', PASSWORD].join(':')}@${host}`;
  // The scheme of a URL may be a dotted word, and a long one may stand before it.
  assert.equal(redact(`GET ${login('a.b-c+d', 'example.com')}/x`), 'GET a.b-c+d://[blanked]@example.com/x');
  assert.equal(redact(`${'a.'.repeat(2000)}b${login('', 'example.com')}`), `${'a.'.repeat(2000)}b://[blanked]@example.com`);
  assert.equal(redact(login('x'.repeat(300), 'example.com')), `${'x'.repeat(300)}://[blanked]@example.com`, 'a scheme of any length, as before');

  // A flag: after any number of dashes, glued to a word, with = or a space.
  assert.equal(redact(`run ---token ${QUERY} --verbose`), 'run ---token [blanked] --verbose');
  assert.equal(redact(`${'-'.repeat(300)}token ${QUERY}`), `${'-'.repeat(300)}token [blanked]`, 'a rule of dashes before it');
  assert.equal(redact(`run --my-api-token=${QUERY}`), 'run --my-api-token=[blanked]');
  assert.equal(redact(`tool--password   ${PASSWORD} next`), 'tool--password   [blanked] next');
  assert.equal(redact(`run --${'x'.repeat(30)}-key-file ${QUERY}`), `run --${'x'.repeat(30)}-key-file [blanked]`);
  assert.equal(redact('run --verbose --keep-going now'), 'run --verbose --keep-going now', 'a flag that only begins like one');
  // The two bounds of a flag, at their edge: a name of 120 characters, and
  // one that says what it holds after 60 others. Past them it is no flag.
  assert.equal(redact(`run --key-${'x'.repeat(116)} ${QUERY}`), `run --key-${'x'.repeat(116)} [blanked]`);
  assert.equal(redact(`run --${'x'.repeat(60)}key ${QUERY}`), `run --${'x'.repeat(60)}key [blanked]`);

  // The Authorization header, with spaces where a client may put them.
  assert.equal(redact(`authorization:   Bearer   ${BEARER}`), 'authorization:   Bearer   [blanked]');
  assert.equal(redact(`{"Authorization": "Basic ${BEARER}"}`), '{"Authorization": "Basic [blanked]"}');
  assert.equal(redact(`proxy-authorization = ${BEARER}, next`), 'proxy-authorization = [blanked], next');
  assert.equal(redact(`authorization: " bearer ${BEARER}"`), 'authorization: " bearer [blanked]"', 'the scheme used to go and the token stay');

  // A JWT, built from parts: alone, behind a dash, behind dots, two in a row.
  const jwt = [`eyJ${'h'.repeat(17)}`, 'p'.repeat(27), `${'s'.repeat(40)}-_s`].join('.');
  assert.equal(redact(`jwt ${jwt} here`), 'jwt [a JWT, blanked] here');
  assert.equal(redact(`x-${jwt}`), 'x-[a JWT, blanked]');
  assert.equal(redact(`1.2.3.${jwt}`), '1.2.3.[a JWT, blanked]');
  assert.equal(redact(`${jwt}.${jwt}`), '[a JWT, blanked].[a JWT, blanked]');
  assert.equal(redact(`${jwt}--`), '[a JWT, blanked]--');
  for (const none of ['eyJ word', `eyJ${'a'.repeat(12)}.short.${'c'.repeat(12)}`]) assert.equal(redact(none), none, 'a word that only begins like one');
});

test('whatever is handed to it, the logger writes a line and never throws', () => {
  const { log, events } = capture();
  const loop = { name: 'loop' };
  loop.self = loop;
  log('odd', { big: 10n, when: new Date(AT), never: new Date('nope'), bytes: Buffer.from('abc'), fn: () => 1, nothing: undefined, none: null, loop, list: Array.from({ length: 50 }, (_, i) => i) });
  log(undefined);
  log('not fields', 'a string');
  const [odd, empty, text] = events();
  assert.deepEqual({ big: odd.big, when: odd.when, never: odd.never, bytes: odd.bytes, none: odd.none }, { big: '10', when: AT, never: null, bytes: { bytes: 3 }, none: null });
  assert.ok(!('fn' in odd) && !('nothing' in odd));
  assert.equal(odd.loop.self.self.self.self.self, '[cut]', 'a loop ends a few levels down');
  assert.equal(odd.list.length, 30);
  assert.equal(empty.message, '');
  assert.equal(text.error, 'a string');

  // A writer that fails once must not take the caller down.
  let fails = 1;
  const written = [];
  const shaky = createLogger({ component: 'shaky', write: line => { if (fails-- > 0) throw new Error('EAGAIN'); written.push(line); } });
  shaky('first');
  assert.match(written[0], /a log line could not be written: EAGAIN/);
  const dead = createLogger({ component: 'dead', write: () => { throw new Error('EPIPE'); } });
  assert.doesNotThrow(() => dead('nowhere to say it'));
});

test('a child carries more fields, and text is for a terminal', () => {
  const lines = [];
  const log = createLogger({ component: 'job', fields: { recipe: 'hello' }, write: line => lines.push(line), now: () => new Date(AT) });
  log.child({ run: 'r1' })('started', { trigger: 'schedule' });
  assert.deepEqual(JSON.parse(lines[0]), { time: AT, level: 'info', component: 'job', message: 'started', recipe: 'hello', run: 'r1', trigger: 'schedule' });

  const text = [];
  const plain = createLogger({ component: 'web', format: 'text', write: line => text.push(line), now: () => new Date(AT) });
  plain('GET /healthz', { status: 200, path: '/a b', tokens: { total: 5 } });
  plain('gave up', { error: Object.assign(new Error('no answer'), { code: 'ETIMEDOUT' }) });
  assert.equal(text[0], `${AT} INFO  web GET /healthz status=200 path="/a b" tokens={"total":5}\n`);
  assert.match(text[1], new RegExp(`^${AT.replace(/\./g, '\\.')} ERROR web gave up error="no answer \\(ETIMEDOUT\\)"\\n\\s+at `));
  plain('failed', { error: errorOutline(new RangeError('words that stay out')) });
  plain('failed', { error: 'said as text' });
  assert.match(text[2], /ERROR web failed error=RangeError\n\s+at /);
  assert.ok(text[3].endsWith('ERROR web failed error="said as text"\n'));

  assert.equal(logFormat({ LOG_FORMAT: 'text' }, { isTTY: false }), 'text');
  assert.equal(logFormat({ LOG_FORMAT: 'json' }, { isTTY: true }), 'json');
  assert.equal(logFormat({ LOG_FORMAT: 'xml' }, { isTTY: true }), 'text');
  assert.equal(logFormat({}, { isTTY: false }), 'json', 'a pod has no terminal');
});

test('a gateway is called by its setting, or by what its pod is called', () => {
  assert.equal(gatewayName({ GATEWAY_NAME: 'post' }, 'anything'), 'post');
  assert.equal(gatewayName({}, 'aemtli-mcp-epost-7c9f8d6b5-x2x4q'), 'epost');
  assert.equal(gatewayName({}, 'aemtli-mcp-onedrive-jobs-5d9c7f6d8-abcde'), 'onedrive-jobs');
  assert.equal(gatewayName({}, 'laptop'), 'laptop');
  assert.equal(typeof gatewayName({}), 'string');
});

// The paths a secret could take into a line, each walked with the real
// logger: the gateway and the server it runs, the model proxy, the web UI and
// its notify port, an MCP server of ämtli's own, and a job.

const FAKE_MCP = fileURLToPath(new URL('./fixtures/fake-mcp.mjs', import.meta.url));
const BIN = fileURLToPath(new URL('../bin/aemtli.mjs', import.meta.url));
const ADMIN = `admin-${'t0'.repeat(14)}`;

/** A gateway on free ports in front of `command`, logging to `log`. */
async function gatewayFor(command, log, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aemtli-log-'));
  writeFileSync(join(dir, 'policy.yaml'), 'default: allow\napprove: [send_*]\ndeny: [secret_*]\n');
  writeFileSync(join(dir, 'token'), `${ADMIN}\n`);
  const { gateway, servers } = await startGateway({
    MCP_COMMAND: JSON.stringify(command), POLICY_FILE: join(dir, 'policy.yaml'), ADMIN_TOKEN_FILE: join(dir, 'token'), STATE_DIR: join(dir, 'state'),
    PORT: '0', ADMIN_PORT: '0', HOST: '127.0.0.1', PATH: process.env.PATH, ...env,
  }, { log });
  const [mcp, admin] = servers.map(s => `http://127.0.0.1:${s.address().port}`);
  let id = 1;
  let sid = null;
  const rpc = async (method, params) => {
    const res = await fetch(`${mcp}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(sid ? { 'mcp-session-id': sid } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }),
    });
    sid ??= res.headers.get('mcp-session-id');
    return res.json();
  };
  const close = async () => {
    await gateway.close();
    for (const s of servers) s.close();
  };
  // A gateway that cannot be reached is closed again: left listening, it
  // would keep the tests from ever ending, with nothing to say why.
  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'aemtli-job', version: '1' } });
  } catch (err) {
    await close();
    throw err;
  }
  return {
    rpc,
    call: (name, args) => rpc('tools/call', { name, arguments: args }),
    admin: (path, method = 'GET') => fetch(`${admin}${path}`, { method, headers: { authorization: `Bearer ${ADMIN}` } }).then(r => r.json()),
    close,
  };
}

test('a gateway the tests cannot reach is closed again, not left listening', async () => {
  const listening = () => process.getActiveResourcesInfo().filter(type => type === 'TCPServerWrap').length;
  const before = listening();
  // It listens on the other loopback address, so the first call is refused.
  await assert.rejects(gatewayFor([process.execPath, FAKE_MCP], () => {}, { HOST: '::1' }));
  // A server that was closed is gone once the loop has come round.
  for (let turn = 0; turn < 2; turn += 1) await new Promise(resolve => { setImmediate(resolve); });
  assert.equal(listening(), before);
});

test('through the gateway: a call is logged by its tool, how it went and how long it took, never by what it carried', async () => {
  const { log, events, text } = capture('mcp-gateway', { gateway: 'post' });
  const gw = await gatewayFor([process.execPath, FAKE_MCP], log, { FAKE_MCP_SECRET: PASSWORD });
  let approval;
  try {
    // The server answers with its arguments and its own secret, and writes a
    // header and a password to its log.
    const read = await gw.call('read_thing', { id: PLAIN, stderr: `Authorization: Bearer ${BEARER} password=${PASSWORD} ${PAT}` });
    assert.ok(read.result.content[0].text.includes(PLAIN) && read.result.content[0].text.includes(PASSWORD), 'the caller gets it all');
    await gw.call('read_thing', { id: PLAIN, fail: true });
    await gw.call('read_thing', { id: '1', stderr: `long ${'y'.repeat(2000)}` });
    const held = await gw.call('send_thing', { to: PLAIN, token: PAT });
    approval = /request (\S+) and/.exec(held.result.content[0].text)[1];
    assert.equal((await gw.admin(`/approvals/${approval}/approve`, 'POST')).status, 'done');
    await gw.call('read_thing', { id: PLAIN, crash: true });
  } finally {
    await gw.close();
  }
  assertClean(text(), { ...SECRETS, ADMIN });
  const all = events();
  assert.ok(all.every(e => e.component === 'mcp-gateway' && e.gateway === 'post'));
  assert.deepEqual(all.find(e => e.message === 'session for aemtli-job'), { time: AT, level: 'info', component: 'mcp-gateway', message: 'session for aemtli-job', gateway: 'post', sessions: 1 });
  const ok = all.find(e => e.message === 'read_thing: ok');
  assert.deepEqual({ tool: ok.tool, outcome: ok.outcome, level: ok.level }, { tool: 'read_thing', outcome: 'ok', level: 'info' });
  assert.ok(Number.isInteger(ok.ms) && ok.bytes > PLAIN.length, 'how long it took and how much came back');
  assert.equal(all.find(e => e.message === 'read_thing: error').level, 'warn');
  assert.equal(all.find(e => e.message === 'read_thing: failed').error.message, 'the MCP server exited (3)');
  assert.ok(all.some(e => e.approval === approval && e.outcome === 'ok' && e.tool === 'send_thing'));
  const said = all.filter(e => e.source === 'server');
  assert.equal(said[0].message, 'mcp: Authorization: Bearer [blanked] password=[blanked] [a token, blanked]');
  assert.equal(said[1].message, `mcp: long ${'y'.repeat(295)}…`, 'a server that talks a lot is cut at 300 characters a line');
});

/** A logger that keeps its lines like `capture`, and `heard`, which waits for one. */
function listening() {
  const kept = capture('mcp-gateway');
  const waiting = new Set();
  const log = (message, fields) => {
    kept.log(message, fields);
    for (const look of waiting) look();
  };
  const heard = pattern => new Promise(resolve => {
    const look = () => {
      const found = kept.events().find(e => pattern.test(e.message));
      if (!found) return;
      waiting.delete(look);
      resolve(found);
    };
    waiting.add(look);
    look();
  });
  return { ...kept, log, heard };
}

// These wait for a line and for nothing else, so the time is only for the
// day one of them does not come.
test('what an MCP server writes to stderr is put together line by line, searched, and then cut', { timeout: 20_000 }, async t => {
  const { log, heard, events, text } = listening();
  const child = spawnChild([process.execPath, FAKE_MCP], { log });
  t.after(() => child.close());
  const call = args => child.request('tools/call', { name: 'read_thing', arguments: args });

  // A token in two writes: each half alone is nothing a pattern knows.
  await call({ stderrOpen: `refreshed with ${PAT.slice(0, 16)}` });
  await call({ stderr: `${PAT.slice(16)} for an hour` });
  await heard(/for an hour/);
  assert.deepEqual(events().map(e => e.message), ['mcp: refreshed with [a token, blanked] for an hour']);

  // An address with a login whose @ is the 301st character: cut first, the
  // password would stand there whole, with nothing after it to know it by.
  const before = `https://${['user', PASSWORD].join(':')}`;
  const lead = 'trying '.repeat(50).slice(0, 299 - before.length);
  const line = `${lead} ${before}@example.com/api again`;
  assert.equal(line.indexOf('@'), 300);
  const shown = `${`${lead} https://[blanked]@example.com/api again`.slice(0, 300)}…`;
  await call({ stderr: line });
  assert.equal((await heard(/^mcp: trying /)).message, `mcp: ${shown}`);
  // The same in a line of ämtli's own logger, which keeps its fields.
  await call({ stderr: JSON.stringify({ time: AT, level: 'warn', component: 'example', message: line }) });
  const own = await heard(/^trying /);
  assert.deepEqual([own.server, own.level, own.message], ['example', 'warn', shown]);
  assertClean(text(), { PASSWORD, 'the first half': PAT.slice(0, 16), 'the second half': PAT.slice(16) });
});

test('of a line an MCP server never ends the beginning is taken, and what it says last is not lost', { timeout: 20_000 }, async t => {
  const { log, heard, events, text } = listening();
  const child = spawnChild([process.execPath, FAKE_MCP], { log });
  t.after(() => child.close());
  const call = args => child.request('tools/call', { name: 'read_thing', arguments: args });

  await call({ stderrOpen: 'y'.repeat(20_000) });
  await heard(/^mcp: y/);
  // The rest of that line, however long it gets, and then a line of its own.
  await call({ stderrOpen: 'z'.repeat(20_000) });
  await call({ stderr: ` and ${PAT}` });
  await call({ stderr: 'a line of its own' });
  await heard(/of its own/);
  assert.deepEqual(events().map(e => e.message), [`mcp: ${'y'.repeat(300)}…`, 'mcp: a line of its own']);

  // No end of line before it dies: the line is written all the same.
  const last = listening();
  const dying = spawnChild([process.execPath, FAKE_MCP], { log: last.log });
  await assert.rejects(dying.request('tools/call', { name: 'read_thing', arguments: { lastWords: `gave up with password=${PASSWORD}` } }), /the MCP server exited \(3\)/);
  assert.equal((await last.heard(/gave up/)).message, 'mcp: gave up with password=[blanked]');
  assertClean(text() + last.text(), { PASSWORD, PAT });
});

test('through the gateway to a server of ämtli\'s own: its lines keep their fields and name the server', async () => {
  // A timetable that is down, so the tool fails after it was given a place.
  const api = createServer((req, res) => res.writeHead(500, { 'content-type': 'application/json' }).end('{}'));
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  const { log, events, text } = capture('mcp-gateway', { gateway: 'transport' });
  const gw = await gatewayFor([process.execPath, BIN, 'mcp-transport'], log, { TRANSPORT_API: `http://127.0.0.1:${api.address().port}/v1` });
  try {
    const answer = await gw.call('transport_locations', { query: PLAIN });
    assert.equal(answer.result.isError, true);
    // What the server wrote reaches the gateway a moment after its answer.
    for (let i = 0; i < 100 && !events().some(e => e.server); i++) await new Promise(r => setTimeout(r, 20));
  } finally {
    await gw.close();
    api.close();
  }
  assertClean(text());
  const line = events().find(e => e.server);
  assert.deepEqual({ message: line.message, server: line.server, tool: line.tool, level: line.level, code: line.code, gateway: line.gateway, component: line.component },
    { message: 'transport_locations: failed', server: 'aemtli-transport', tool: 'transport_locations', level: 'warn', code: 500, gateway: 'transport', component: 'mcp-gateway' });
});

test('an MCP server of ämtli\'s own logs that a tool failed, not what it was called with', async () => {
  const { log, events, text } = capture('mcp-test');
  const input = new PassThrough();
  const output = new PassThrough();
  const out = [];
  output.on('data', chunk => out.push(...String(chunk).split('\n').filter(Boolean).map(l => JSON.parse(l))));
  const tools = [{ name: 'echo_thing', description: 'Fails.', inputSchema: { type: 'object' }, run: async ({ what }) => { throw Object.assign(new Error(`no such thing: ${what} (password=${PASSWORD})`), { status: 404 }); } }];
  const done = serveStdio({ name: 'mcp-test', version: '1', tools, input, output, log });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo_thing', arguments: { what: PLAIN } } })}\n`);
  for (let i = 0; i < 100 && !out.length; i++) await new Promise(r => setTimeout(r, 5));
  input.end();
  await done;
  assert.ok(out[0].result.content[0].text.includes(PLAIN), 'the caller is told why');
  assertClean(text());
  assert.deepEqual(events(), [{ time: AT, level: 'warn', component: 'mcp-test', message: 'echo_thing: failed', tool: 'echo_thing', code: 404 }]);
});

test('through the model proxy: a call is one line with its path and status, without the key, the query or the prompt', async () => {
  const provider = createServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(req.url.startsWith('/v1/busy') ? 529 : 200, { 'content-type': 'application/json', 'request-id': 'req_011' }).end('{"content":[]}'));
  });
  await new Promise(r => provider.listen(0, '127.0.0.1', r));
  const { log, events, text } = capture('model-proxy');
  const start = upstream => new Promise(resolve => {
    const server = createServer(createModelProxy({ upstream, header: 'x-api-key', key: () => KEY, log }));
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  const post = (server, path) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path, method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${BEARER}`, 'x-api-key': PAT, cookie: `s=${PASSWORD}` } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: PLAIN }] }));
  });
  const proxy = await start(`http://127.0.0.1:${provider.address().port}`);
  const dead = await start('http://127.0.0.1:9');
  try {
    assert.equal(await post(proxy, `/v1/messages?api_key=${QUERY}`), 200);
    assert.equal(await post(proxy, '/v1/busy'), 529);
    assert.equal(await post(proxy, `/admin?key=${QUERY}`), 403);
    assert.equal(await post(dead, `/v1/messages?api_key=${QUERY}`), 502);
    for (let i = 0; i < 100 && events().filter(e => e.status).length < 4; i++) await new Promise(r => setTimeout(r, 10));
  } finally {
    for (const s of [proxy, dead, provider]) s.close();
  }
  assertClean(text());
  const calls = events().filter(e => e.status);
  assert.deepEqual(calls.map(e => [e.message, e.level, e.path, e.status, e.request]), [
    ['POST /v1/messages 200', 'info', '/v1/messages', 200, 'req_011'],
    ['POST /v1/busy 529', 'warn', '/v1/busy', 529, 'req_011'],
    ['POST /admin 403', 'warn', '/admin', 403, undefined],
    ['POST /v1/messages 502', 'warn', '/v1/messages', 502, undefined],
  ]);
  assert.ok(calls.every(e => Number.isInteger(e.ms)));
  const failed = events().find(e => e.error);
  assert.equal(failed.level, 'error');
  assert.equal(failed.error.code, 'ECONNREFUSED');
});

test('through the web UI and its notify port: a refused request is logged by its path, a push by whether it went out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aemtli-log-ui-'));
  mkdirSync(join(root, 'recipes'));
  const { log, events, text } = capture('web');
  const k8s = { listCronJobs: async () => { throw new Error(`api down for token=${QUERY}`); }, listJobs: async () => [] };
  const verify = async token => { if (token !== 'good') throw new Error('bad signature'); return { email: 'owner@example.com' }; };
  const server = await startServer({ k8s, dataDir: join(root, 'data'), recipesDir: join(root, 'recipes'), verify, allowedOrigin: 'https://chores.example', version: '0', log }, { port: 0, host: '127.0.0.1' });
  const pushed = [];
  const notify = await startNotifyServer({ notify: async m => { pushed.push(m); return true; }, token: BEARER, port: 0, host: '127.0.0.1', origin: 'https://chores.example', log });
  const get = (path, token) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { 'cf-access-jwt-assertion': token, cookie: `CF_Authorization=${PAT}`, authorization: `Bearer ${BEARER}` } }).then(r => r.status);
  try {
    assert.equal(await get(`/recipes/hello?code=${QUERY}&state=1`, PAT), 403);
    assert.equal(await get(`/?session=${QUERY}`, 'good'), 500);
    const sent = await fetch(`http://127.0.0.1:${notify.address().port}/notify`, { method: 'POST', headers: { authorization: `Bearer ${BEARER}`, 'content-type': 'application/json' }, body: JSON.stringify({ title: PLAIN, message: PLAIN }) });
    assert.deepEqual(await sent.json(), { delivered: true });
    assert.equal(pushed[0].title, PLAIN, 'the push itself carries it');
  } finally {
    server.closeAllConnections();
    server.close();
    notify.close();
  }
  assertClean(text());
  const all = events();
  assert.deepEqual(all.map(e => [e.level, e.message]), [
    ['warn', 'refused GET /recipes/hello: bad signature'],
    ['error', 'error on GET /: api down for token=[blanked]'],
    ['info', 'notify from a job: sent'],
  ]);
  assert.deepEqual({ method: all[0].method, path: all[0].path }, { method: 'GET', path: '/recipes/hello' });
  assert.equal(all[2].delivered, true);
});

test('through a job: what the runner did is in the pod\'s log, what the job wrote stays with its run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aemtli-log-job-'));
  const recipesDir = join(root, 'recipes');
  const dataDir = join(root, 'data');
  mkdirSync(recipesDir);
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'notify-token'), `${BEARER}\n`);
  writeFileSync(join(recipesDir, 'letters.mjs'), `export default async function (ctx) {
  ctx.log('read the letter: ' + ctx.params.subject);
  ctx.problem('one letter could not be read: ' + ctx.params.subject);
  await ctx.notify({ title: ctx.params.subject, message: ctx.params.subject });
  await ctx.ask({ prompt: ctx.params.subject });
  throw new Error('the post office said: ' + ctx.params.subject + ' password=' + ctx.params.password);
}
`);
  const seen = [];
  const relay = createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume();
    req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end('{"delivered":true}'));
  });
  await new Promise(r => relay.listen(0, '127.0.0.1', r));
  const anthropic = { messages: { create: async () => ({ content: [{ type: 'text', text: PLAIN }], usage: { input_tokens: 7, output_tokens: 3 }, stop_reason: 'end_turn' }) } };
  const { log, events, text } = capture('job');
  let record;
  try {
    record = await runJob({
      name: 'letters', recipesDir, dataDir, trigger: 'schedule', anthropic, podLog: log,
      params: { subject: PLAIN, password: PASSWORD },
      env: { NOTIFY_URL: `http://127.0.0.1:${relay.address().port}/notify`, NOTIFY_TOKEN_FILE: join(dataDir, 'notify-token') },
    });
  } finally {
    relay.close();
  }
  assert.equal(seen[0], `Bearer ${BEARER}`, 'the push carried its token');
  assert.equal(record.status, 'failed');
  const runLog = readFileSync(join(dataDir, 'runs', 'letters', record.id, 'run.log'), 'utf8');
  assert.ok(runLog.includes(`read the letter: ${PLAIN}`), 'the run page has what the job wrote');
  // Why it failed is the job's own text: with the run, not in the pod's log.
  assert.match(record.error, /the post office said/);
  assertClean(text());
  const all = events();
  assert.ok(all.every(e => e.component === 'job' && e.recipe === 'letters' && e.run === record.id), 'every line says which run');
  assert.deepEqual(all.map(e => [e.level, e.message]), [
    ['info', 'started'],
    ['warn', 'a problem was recorded'],
    ['info', 'notified'],
    ['info', 'asked claude-haiku-5-5'],
    ['error', 'failed'],
  ]);
  assert.equal(all[0].trigger, 'schedule');
  assert.equal(all[1].problems, 1);
  assert.deepEqual({ in: all[3].in, out: all[3].out }, { in: 7, out: 3 });
  assert.deepEqual(Object.keys(all[4].error), ['name', 'stack'], 'where it was thrown, not what it said');
  assert.match(all[4].error.stack, /letters\.mjs/);
});
