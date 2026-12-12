import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import Anthropic from '@anthropic-ai/sdk';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runJob } from '../src/run/job.mjs';
import { qrPdf, blankPdf } from './fixtures/pdf.mjs';

/** Two pages, a QR code on each. */
const twoCodes = () => qrPdf('first code', 'second code');
import { jobMeta } from '../src/run/meta.mjs';
import { startGateway } from '../src/gateway/server.mjs';
import { createMcpClient } from '../src/run/mcp-client.mjs';
import { pruneRuns, createRunDir, writeJsonAtomic, listRuns } from '../src/store/runs.mjs';
import { parseFeed, isRelease } from '../deploy/kubernetes/example/recipes/release-watch.mjs';

const fixture = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const EXAMPLE_JOB = fileURLToPath(new URL('../deploy/kubernetes/example/recipes/release-watch.mjs', import.meta.url));

/** A temp recipes dir with the given job files, and a data dir. */
function dirs(jobs) {
  const root = mkdtempSync(join(tmpdir(), 'aemtli-job-'));
  const recipesDir = join(root, 'recipes');
  mkdirSync(recipesDir);
  for (const [name, source] of Object.entries(jobs)) writeFileSync(join(recipesDir, `${name}.mjs`), source);
  return { recipesDir, dataDir: join(root, 'data') };
}

const read = (dataDir, name, id, file) => readFileSync(join(dataDir, 'runs', name, id, file), 'utf8');

/** The fake model as a real HTTP server, reached through the real SDK. */
async function withFakeModel(body) {
  const child = spawn(process.execPath, [fixture('fake-llm.mjs')], { env: { ...process.env, FAKE_LLM_PORT: '0', FAKE_LLM_REPLY: 'Kurz gesagt: alles gut.', FAKE_LLM_REQUIRE_KEY: '' } });
  const port = await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { const m = String(d).match(/listening on (\d+)/); if (m) resolve(Number(m[1])); });
    child.on('error', reject);
  });
  try {
    await body(`http://127.0.0.1:${port}`);
  } finally {
    child.kill();
  }
}

test('a job asks the model through the SDK, keeps state, and is recorded like a run', () =>
  withFakeModel(async host => {
    const { recipesDir, dataDir } = dirs({ digest: `// title: Digest
// description: Says something short
export default async function (ctx) {
  ctx.state.runs = (ctx.state.runs ?? 0) + 1;
  ctx.saveState();
  const said = await ctx.ask({ prompt: 'Sag etwas.' });
  ctx.log('asked once');
  return \`## Run \${ctx.state.runs}\\n\\n\${said} \${ctx.params.who ?? ''}\`;
}
` });
    const env = { ANTHROPIC_HOST: host, ANTHROPIC_API_KEY: 'placeholder' };
    const first = await runJob({ name: 'digest', recipesDir, dataDir, env, trigger: 'schedule', params: { who: 'Sebi' } });
    assert.equal(first.status, 'succeeded');
    assert.equal(first.kind, 'job');
    assert.equal(first.trigger, 'schedule');
    assert.equal(first.model, 'claude-haiku-5-5');
    assert.deepEqual(first.tokens, { input: 10, output: 5, total: 15 });
    assert.equal(read(dataDir, 'digest', first.id, 'result.md'), '## Run 1\n\nKurz gesagt: alles gut. Sebi\n');
    assert.match(read(dataDir, 'digest', first.id, 'run.log'), /asked claude-haiku-5-5: 10 in, 5 out\n.*asked once/);
    const second = await runJob({ name: 'digest', recipesDir, dataDir, env });
    assert.match(read(dataDir, 'digest', second.id, 'result.md'), /^## Run 2/, 'the state came back');
  }));

test('a job calls a gateway like an agent does, approvals included', async () => {
  const gw = mkdtempSync(join(tmpdir(), 'aemtli-jobgw-'));
  writeFileSync(join(gw, 'policy.yaml'), 'allow: [read_*]\napprove: [send_*]\n');
  writeFileSync(join(gw, 'token'), 'gateway-token-for-the-tests-0123456789');
  const { gateway, servers } = await startGateway({
    MCP_COMMAND: JSON.stringify([process.execPath, fixture('fake-mcp.mjs')]), POLICY_FILE: join(gw, 'policy.yaml'),
    ADMIN_TOKEN_FILE: join(gw, 'token'), STATE_DIR: join(gw, 'state'), PORT: '0', ADMIN_PORT: '0', HOST: '127.0.0.1', PATH: process.env.PATH,
  }, { log: () => {} });
  try {
    const { recipesDir, dataDir } = dirs({ post: `export default async function (ctx) {
  const box = ctx.mcp('fake');
  const tools = (await box.tools()).map(t => t.name).join(',');
  const read = await box.call('read_thing', { id: '1' });
  const send = await box.call('send_thing', { to: 'x' });
  return [tools, read.text, send.text].join('\\n');
}
` });
    const run = await runJob({ name: 'post', recipesDir, dataDir, gateways: { fake: `http://127.0.0.1:${servers[0].address().port}/mcp` }, anthropic: null });
    assert.equal(run.status, 'succeeded', run.error);
    const [tools, readText, sendText] = read(dataDir, 'post', run.id, 'result.md').trim().split('\n');
    assert.equal(tools, 'read_thing,send_thing,secret_thing,secret_login,secret_status');
    assert.match(readText, /^read_thing \{"id":"1"\} call 1/);
    assert.match(sendText, /^Not done yet: send_thing needs the owner's approval/);
    assert.equal(run.tokens.total, 0, 'no model, no tokens');
    assert.equal(gateway.sessions.size, 0, 'the session was closed');

    // One session for calls made at once, and a new one when the gateway
    // dropped the old.
    const client = createMcpClient(`http://127.0.0.1:${servers[0].address().port}/mcp`);
    await Promise.all([client.call('read_thing', {}), client.call('read_thing', {}), client.tools()]);
    assert.equal(gateway.sessions.size, 1);
    for (const [id, s] of gateway.sessions) { gateway.sessions.delete(id); await s.child.close(); }
    assert.match((await client.call('read_thing', { again: true })).text, /call 1 /, 'a fresh session, a fresh server');
    await client.close();
    assert.equal(gateway.sessions.size, 0);
  } finally {
    await gateway.close();
    for (const s of servers) s.close();
  }
});

test('a job that throws, has no default export, or names an unknown gateway has failed, with the reason', async () => {
  const { recipesDir, dataDir } = dirs({
    boom: 'export default async () => { throw new Error("the feed is gone"); }\n',
    empty: 'export const x = 1;\n',
    lost: 'export default async ctx => ctx.mcp("nowhere");\n',
    // Taken off ctx, as a recipe might: it still finds its gateway.
    board: 'export default async ({ cards }) => cards().ensure("x", { title: "t" });\n',
  });
  const runs = await Promise.all(['boom', 'empty', 'lost', 'board'].map(name => runJob({ name, recipesDir, dataDir, anthropic: null })));
  assert.deepEqual(runs.map(r => [r.status, r.error]), [
    ['failed', 'the feed is gone'],
    ['failed', 'empty.mjs has no default export to run'],
    ['failed', 'no gateway "nowhere" in MCP_GATEWAYS'],
    ['failed', 'no gateway "kanban" in MCP_GATEWAYS'],
  ]);
  await assert.rejects(runJob({ name: '../x', recipesDir, dataDir }), /not a job name/);
  await assert.rejects(runJob({ name: 'missing', recipesDir, dataDir }), /no job file/);
});

test('an answer cut at its length limit says so', async () => {
  const { recipesDir, dataDir } = dirs({ cut: 'export default async ctx => ctx.ask({ prompt: "long", maxTokens: 5 });\n' });
  const anthropic = { messages: { create: async () => ({ content: [{ type: 'text', text: 'half a sen' }], stop_reason: 'max_tokens', usage: { input_tokens: 3, output_tokens: 5 } }) } };
  const run = await runJob({ name: 'cut', recipesDir, dataDir, anthropic });
  assert.equal(read(dataDir, 'cut', run.id, 'result.md'), 'half a sen\n\n*The answer was cut at its length limit.*\n');
  assert.match(read(dataDir, 'cut', run.id, 'run.log'), /cut at 2053 tokens/);
});

test('ask leaves room for thinking, keeps it short, and fails when only thinking came back', async () => {
  const seen = [];
  const { recipesDir, dataDir } = dirs({ think: 'export default async ctx => ctx.ask({ prompt: "x", maxTokens: 100 });\n' });
  const anthropic = { messages: { create: async req => {
    seen.push(req);
    return { content: [{ type: 'thinking', thinking: '', signature: 's' }], stop_reason: 'max_tokens', usage: { input_tokens: 3, output_tokens: 2148 } };
  } } };
  const run = await runJob({ name: 'think', recipesDir, dataDir, anthropic });
  assert.equal(seen[0].max_tokens, 2148);
  assert.deepEqual(seen[0].output_config, { effort: 'low' });
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'the model used its 2148 tokens before it answered');
  assert.equal(run.tokens.total, 2151, 'what it cost is still counted');
});

test('a state that cannot be read starts empty, and the log says so', async () => {
  const { recipesDir, dataDir } = dirs({ s: 'export default async ctx => JSON.stringify(ctx.state);\n' });
  mkdirSync(join(dataDir, 'runs', 's'), { recursive: true });
  writeFileSync(join(dataDir, 'runs', 's', 'state.json'), '{broken');
  const run = await runJob({ name: 's', recipesDir, dataDir, anthropic: null });
  assert.equal(read(dataDir, 's', run.id, 'result.md'), '{}\n');
  assert.match(read(dataDir, 's', run.id, 'run.log'), /could not be read and starts empty/);
});

test('a keep count that is not a positive whole number prunes nothing', () => {
  const { dataDir } = dirs({});
  for (const id of ['20261011T120000Z-0001', '20261011T120001Z-0002']) writeJsonAtomic(join(createRunDir(dataDir, 'x', id), 'run.json'), { id, recipe: 'x' });
  for (const keep of [NaN, 0, -1, 1.5, undefined]) assert.equal(pruneRuns(dataDir, 'x', keep), 0, String(keep));
  assert.equal(listRuns(dataDir, 'x').length, 2);
  assert.equal(pruneRuns(dataDir, 'x', 1), 1);
});

test('a job can push once through ntfy, and a run without the settings says so', async () => {
  const pushes = [];
  const ntfy = createServer((req, res) => {
    let text = '';
    req.on('data', c => { text += c; });
    req.on('end', () => { pushes.push({ path: req.url, headers: req.headers, text }); res.writeHead(pushes.length > 1 ? 503 : 200).end('{}'); });
  });
  await new Promise(r => ntfy.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${ntfy.address().port}/`;
  const { recipesDir, dataDir } = dirs({ push: `export default async function (ctx) {
  const first = await ctx.notify({ title: 'Heute: 3 Termine', message: 'Grüessech' });
  const second = await ctx.notify({ title: 'again', message: 'x' });
  return \`\${first} \${second}\`;
}
` });
  const tokenFile = join(dataDir, 'ntfy-token');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(tokenFile, 'tk_secret\n');
  try {
    const env = { NTFY_URL: url, NTFY_TOPIC: 'chores', NTFY_TOKEN_FILE: tokenFile, PUBLIC_ORIGIN: 'https://chores.example' };
    const run = await runJob({ name: 'push', recipesDir, dataDir, env, anthropic: null });
    assert.equal(read(dataDir, 'push', run.id, 'result.md'), 'true false\n', 'a refused push is false, not a failure');
    assert.equal(run.status, 'succeeded');
    assert.equal(pushes.length, 2);
    assert.equal(pushes[0].path, '/', 'published as JSON to the server, the topic inside');
    assert.equal(pushes[0].headers.authorization, 'Bearer tk_secret');
    assert.equal(pushes[0].headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(pushes[0].text), { topic: 'chores', title: 'Heute: 3 Termine', message: 'Grüessech', tags: ['bell'], click: 'https://chores.example' });
    assert.match(read(dataDir, 'push', run.id, 'run.log'), /could not notify: ntfy answered 503/);

    const without = await runJob({ name: 'push', recipesDir, dataDir, anthropic: null });
    assert.equal(read(dataDir, 'push', without.id, 'result.md'), 'false false\n');
    assert.match(read(dataDir, 'push', without.id, 'run.log'), /nothing to notify with: set NOTIFY_URL and NOTIFY_TOKEN_FILE, or NTFY_URL, NTFY_TOPIC and NTFY_TOKEN_FILE/);
  } finally {
    ntfy.close();
  }
});

test('with NOTIFY_URL a job pushes through the web pod, which sends it on, and ntfy is not asked', async () => {
  const seen = [];
  let delivered = true;
  const web = createServer((req, res) => {
    let text = '';
    req.on('data', c => { text += c; });
    req.on('end', () => { seen.push({ path: req.url, headers: req.headers, body: JSON.parse(text) }); res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ delivered })); });
  });
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  const { recipesDir, dataDir } = dirs({ relay: `export default async function (ctx) {
  const first = await ctx.notify({ title: 'Frist:\\n Prämie', message: 'Bis Freitag', tags: 'warning' });
  const second = await ctx.notify({ title: 'again', message: 'x' });
  return \`\${first} \${second}\`;
}
` });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'notify-token'), 'job-token\n');
  try {
    const env = {
      NOTIFY_URL: `http://127.0.0.1:${web.address().port}/notify`,
      NOTIFY_TOKEN_FILE: join(dataDir, 'notify-token'),
      // Set as well, and left alone: the web pod sends on to ntfy itself.
      NTFY_URL: 'http://127.0.0.1:9/', NTFY_TOPIC: 'chores', NTFY_TOKEN_FILE: join(dataDir, 'notify-token'),
      PUBLIC_ORIGIN: 'https://chores.example',
    };
    const first = await runJob({ name: 'relay', recipesDir, dataDir, env, anthropic: null, fetchImpl: async (url, init) => { if (seen.length) delivered = false; return fetch(url, init); } });
    assert.equal(read(dataDir, 'relay', first.id, 'result.md'), 'true false\n', 'a push no channel took is false');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].path, '/notify');
    assert.equal(seen[0].headers.authorization, 'Bearer job-token');
    assert.deepEqual(seen[0].body, { title: 'Frist: Prämie', message: 'Bis Freitag', click: 'https://chores.example', tags: 'warning' });
    assert.match(read(dataDir, 'relay', first.id, 'run.log'), /could not notify: the web pod had no channel that took it/);
  } finally {
    web.close();
  }
});

test('a push whose connection is refused is tried again, an answer is not', async () => {
  const { recipesDir, dataDir } = dirs({ retry: `export default async function (ctx) {
  const first = await ctx.notify({ title: 'a', message: 'b' });
  const second = await ctx.notify({ title: 'c', message: 'd' });
  return \`\${first} \${second}\`;
}
` });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'notify-token'), 'job-token');
  const refused = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    // The first push gets through on the third try; the second never does.
    if (calls <= 2 || calls >= 4) throw refused();
    return { ok: true, status: 200, json: async () => ({ delivered: true }) };
  };
  const env = { NOTIFY_URL: 'http://aemtli-web:8082/notify', NOTIFY_TOKEN_FILE: join(dataDir, 'notify-token') };
  const said = [];
  const run = await runJob({ name: 'retry', recipesDir, dataDir, env, anthropic: null, fetchImpl, retryMs: 5, notifyWaitMs: 60, podLog: (message, fields) => said.push([message, fields.level, fields.code]) });
  assert.equal(read(dataDir, 'retry', run.id, 'result.md'), 'true false\n');
  assert.ok(calls >= 3 + 3, `three tries for the first, and the second is tried for as long as it is given (${calls} tries)`);
  const log = read(dataDir, 'retry', run.id, 'run.log');
  assert.equal(log.match(/could not reach the web pod \(ECONNREFUSED\), trying again/g).length, 2, 'said once for each push, not at every try');
  assert.match(log, /could not notify: fetch failed/);
  assert.deepEqual(said.filter(([message]) => /could not reach/.test(message)), [
    ['could not reach the web pod, trying again', 'warn', 'ECONNREFUSED'],
    ['could not reach the web pod, trying again', 'warn', 'ECONNREFUSED'],
  ]);

  // A web pod that is away for longer than the push is given: one try, as
  // before there was any waiting.
  calls = 4;
  const short = await runJob({ name: 'retry', recipesDir, dataDir, env, anthropic: null, fetchImpl, retryMs: 5, notifyWaitMs: 0 });
  assert.equal(read(dataDir, 'retry', short.id, 'result.md'), 'false false\n');
  assert.equal(calls, 4 + 2);

  // A timeout is not tried again: the push may have gone out already.
  let timedOut = 0;
  const slow = async () => { timedOut += 1; throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); };
  const again = await runJob({ name: 'retry', recipesDir, dataDir, env, anthropic: null, fetchImpl: slow, retryMs: 1, notifyWaitMs: 1000 });
  assert.equal(read(dataDir, 'retry', again.id, 'result.md'), 'false false\n');
  assert.equal(timedOut, 2, 'one try each');
});

test('a title keeps its umlauts and is cut to one line a phone can show', async () => {
  const seen = [];
  const ntfy = createServer((req, res) => { let t = ''; req.on('data', c => { t += c; }); req.on('end', () => { seen.push(JSON.parse(t).title); res.writeHead(200).end('{}'); }); });
  await new Promise(r => ntfy.listen(0, '127.0.0.1', r));
  const { recipesDir, dataDir } = dirs({ odd: "export default async ctx => ctx.notify({ title: 'Grüessech ✓ ' + 'x'.repeat(200), message: 'y' });\n" });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 't'), 'tk');
  try {
    await runJob({ name: 'odd', recipesDir, dataDir, anthropic: null, env: { NTFY_URL: `http://127.0.0.1:${ntfy.address().port}`, NTFY_TOPIC: 'c', NTFY_TOKEN_FILE: join(dataDir, 't') } });
    assert.equal(seen[0].length, 120);
    assert.match(seen[0], /^Grüessech ✓ x+$/);
  } finally {
    ntfy.close();
  }
});

/** A one-page PDF with the given lines of text, built by hand. */
function pdf(lines) {
  const text = lines.map((l, i) => `BT /F1 11 Tf 40 ${780 - i * 16} Td (${l.replace(/[()\\]/g, '\\$&')}) Tj ET`).join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(text, 'latin1')} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = Buffer.byteLength(out, 'latin1');
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('a job reads a PDF as text, with the layout kept', async () => {
  const { recipesDir, dataDir } = dirs({ pdf: 'export default async ctx => ctx.pdfText(Buffer.from(ctx.params.pdf, "base64"));\n' });
  const bytes = pdf(['Montag, 5. Oktober 2026', '09:30   11:00   Behandlung   Raum 2', 'Grüessech']);
  const run = await runJob({ name: 'pdf', recipesDir, dataDir, anthropic: null, params: { pdf: bytes.toString('base64') } });
  assert.equal(run.status, 'succeeded', run.error);
  const text = read(dataDir, 'pdf', run.id, 'result.md');
  assert.match(text, /Montag, 5\. Oktober 2026/);
  assert.match(text, /09:30\s+11:00\s+Behandlung\s+Raum 2/);
  assert.match(text, /Grüessech/, 'decoded as UTF-8');
  const bad = await runJob({ name: 'pdf', recipesDir, dataDir, anthropic: null, params: { pdf: Buffer.from('not a pdf').toString('base64') } });
  assert.equal(bad.status, 'failed');
  assert.match(bad.error, /^pdftotext: /);
});

test('a job file names itself in its first comment lines', () => {
  assert.deepEqual(jobMeta('// title: Release watch\n// description: What changed\nexport default 1;\n'), { title: 'Release watch', description: 'What changed' });
  assert.deepEqual(jobMeta('export default 1;\n// title: within twenty lines\n'), { title: 'within twenty lines', description: undefined });
  assert.equal(jobMeta(`${'\n'.repeat(20)}// title: too late\n`).title, undefined, 'only the head of the file');
  assert.deepEqual(jobMeta('export default 1;\n'), { title: undefined, description: undefined });
});

test('release feeds: the tag from the link, the notes decoded once, pre-releases told apart', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en-US">
  <title>Release notes from core</title>
  <entry xml:lang="en-US">
    <id>tag:github.com,2008:Repository/1/2026.10.1</id>
    <updated>2026-10-10T16:14:23Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/o/r/releases/tag/v2.0%2Bk3s1"/>
    <title>The big one</title>
    <content type="html">&lt;ul&gt;&lt;li&gt;a &amp;lt;b&amp;gt; &amp;#x27;fix&amp;#8217; &lt;a href=&quot;https://x.example&quot;&gt;#1&lt;/a&gt;&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
  <entry><updated>soon</updated><title><![CDATA[v1.0 & more]]></title><content type="html"><![CDATA[<p>cdata notes</p>]]></content></entry>
</feed>`;
  assert.deepEqual(parseFeed(xml), [
    { tag: 'v2.0+k3s1', updated: '2026-10-10T16:14:23Z', notes: "a <b> 'fix’ #1" },
    { tag: 'v1.0 & more', updated: 'soon', notes: 'cdata notes' },
  ]);
  assert.deepEqual(parseFeed('<feed></feed>'), []);
  // Tags as they appear in the five feeds the example reads, and a few more.
  const skip = ['v3.6.0-rc2', 'gitops-engine/v3.6.0-rc2', 'v1.37.1-rc2+k3s1', 'gdk-v0.1.0-alpha.11', 'v2.0.0-beta.1', '2026.10.0b2', 'v1.2.0-b1',
    'v4.0.0-preview', '1.0-dev', 'v2.5.0-rc.1', '2026.10.0.rc1', 'v1.0.0-alpha', 'v9-nightly', 'stable', 'latest'];
  const report = ['v1.36.5+k3s1', 'v1.37.1+k3s1', '2026.10.1', 'v3.5.4', '2026.10.0', 'gitops-engine/v1.0.0', 'v1.54.0', 'release-2026.1'];
  for (const t of skip) assert.ok(!isRelease(t), `${t} is skipped`);
  for (const t of report) assert.ok(isRelease(t), `${t} is reported`);
});

/** An Atom feed with the given entries. */
const feed = entries => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${entries.map(([tag, updated, notes]) => `<entry><updated>${updated}</updated><link rel="alternate" type="text/html" href="https://github.com/x/y/releases/tag/${tag}"/><title>Release ${tag}</title><content type="html">${notes}</content></entry>`).join('')}</feed>`;

test('release-watch: code reads and filters the feeds, the model only sums up what is new', async () => {
  const { recipesDir, dataDir } = dirs({});
  copyFileSync(EXAMPLE_JOB, join(recipesDir, 'release-watch.mjs'));
  const feeds = {
    'a/one': feed([
      ['v2.0.0', '2026-10-10T10:00:00Z', '&lt;p&gt;Breaking: config &amp;amp; flags renamed&lt;/p&gt;'],
      ['v2.1.0-rc1', '2026-10-10T11:00:00Z', 'a release candidate'],
      ['v1.9.1', '2026-09-30T10:00:00Z', 'within two weeks'],
      ['v1.9.0', '2026-09-01T10:00:00Z', 'too old'],
    ]),
    'b/two': feed([['2026.10.0b2', '2026-10-09T10:00:00Z', 'beta'], ['2026.10.0', '2026-10-08T10:00:00Z', 'Fixes']]),
  };
  const fetched = [];
  const fetchImpl = async url => {
    fetched.push(url);
    const repo = url.match(/github\.com\/(.+)\/releases\.atom/)[1];
    return feeds[repo] ? new Response(feeds[repo]) : new Response('no', { status: 404 });
  };
  const prompts = [];
  const anthropic = { messages: { create: async req => {
    prompts.push(req);
    return { content: [{ type: 'text', text: '- **a/one v2.0.0** (2026-10-10): flags renamed' }], usage: { input_tokens: 300, output_tokens: 40 } };
  } } };
  const now = () => new Date('2026-10-11T12:00:00Z');
  const params = { repos: 'a/one, b/two, c/gone' };

  const first = await runJob({ name: 'release-watch', recipesDir, dataDir, params, anthropic, fetchImpl, now });
  assert.equal(first.status, 'degraded', first.error ?? 'c/gone answered 404, so this run did not do all of its work');
  assert.deepEqual(fetched, ['https://github.com/a/one/releases.atom', 'https://github.com/b/two/releases.atom', 'https://github.com/c/gone/releases.atom']);
  assert.equal(prompts.length, 1, 'one model call for all new releases');
  const asked = prompts[0].messages[0].content;
  assert.match(asked, /a\/one v2\.0\.0 \(2026-10-10\):\nBreaking: config & flags renamed\n/, 'entities decoded, tags gone');
  assert.match(asked, /b\/two 2026\.10\.0 \(2026-10-08\):\nFixes/);
  assert.match(asked, /a\/one v1\.9\.1 \(2026-09-30\)/, 'two weeks back: a missed run loses nothing');
  assert.doesNotMatch(asked, /rc1|2026\.10\.0b2|v1\.9\.0 /, 'no pre-releases, nothing older than two weeks');
  assert.doesNotMatch(asked, /Release v2/, 'tags, not release names');
  assert.equal(prompts[0].model, 'claude-haiku-5-5');
  assert.deepEqual(first.tokens, { input: 300, output: 40, total: 340 });
  const result = read(dataDir, 'release-watch', first.id, 'result.md');
  assert.match(result, /^- \*\*a\/one v2\.0\.0\*\*/);
  assert.match(result, /\*\*Not read:\*\*\n- c\/gone: the feed answered 404/);
  const dead = await runJob({ name: 'release-watch', recipesDir, dataDir, params: { repos: 'd/dead' }, anthropic, fetchImpl: async () => { throw new Error('connect ETIMEDOUT'); }, now });
  assert.equal(dead.status, 'degraded', 'one feed that cannot be reached is a line in the report and a hole in the run');
  assert.match(read(dataDir, 'release-watch', dead.id, 'result.md'), /- d\/dead: connect ETIMEDOUT/);

  // The same feeds again: nothing new, so no model call and no tokens.
  const second = await runJob({ name: 'release-watch', recipesDir, dataDir, params, anthropic, fetchImpl, now });
  assert.equal(prompts.length, 1);
  assert.equal(second.tokens.total, 0);
  assert.match(read(dataDir, 'release-watch', second.id, 'result.md'), /^Nothing new since the last report\./);
});

test('a gateway that is not up yet is waited for; one that never comes up fails with how long it was given', async () => {
  const refused = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  let tries = 0;
  const lines = [];
  const signals = [];
  const fetchImpl = async (url, init) => {
    tries++;
    signals.push(init.signal);
    if (tries < 3) throw refused();
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { headers: { 'content-type': 'application/json', 'mcp-session-id': 's' } });
  };
  const late = createMcpClient('http://gw/mcp', { fetchImpl, retryMs: 5, waitMs: 1000, log: l => lines.push(l) });
  await late.tools().catch(() => {});
  assert.ok(tries >= 3, 'it kept trying');
  // Each try has a deadline of its own, so the wait does not eat the call's.
  assert.ok(signals.every(x => x instanceof AbortSignal));
  assert.equal(new Set(signals).size, signals.length);
  assert.deepEqual(lines, ['http://gw/mcp is not reachable (ECONNREFUSED); waiting for it']);

  const never = createMcpClient('http://gw/mcp', { fetchImpl: async () => { throw refused(); }, retryMs: 5, waitMs: 30 });
  await assert.rejects(never.tools(), /was not reachable for 0 s: fetch failed \(ECONNREFUSED\)/);

  // A reset is not "not there": it is not waited for. Opening a session is
  // safe to ask again, so it is, twice.
  let resets = 0;
  const reset = createMcpClient('http://gw/mcp', { fetchImpl: async () => { resets++; throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); }, retryMs: 5, waitMs: 1000, repeatMs: 1 });
  await assert.rejects(reset.tools(), /fetch failed/);
  assert.equal(resets, 3);
});

const MOODY_TOOLS = [
  { name: 'read_thing', annotations: { readOnlyHint: true } },
  { name: 'send_thing', annotations: { readOnlyHint: false } },
  { name: 'plain_thing' },
];

/**
 * A gateway of few words for the client's tests. It opens a session, lists
 * three tools, and asks `fate(n, name)` what the n-th tool call gets: 'cut'
 * ends the connection without an answer, 'away' answers 503 the way a proxy
 * in between would, 'broken' answers 500 as a gateway that failed itself
 * does, 'hang' never answers, anything else is the tool's answer.
 * `opens` and `lists` say the same for the n-th initialize and tools/list.
 */
async function moodyGateway(fate = () => 'ok', { opens = () => 'ok', lists = () => 'ok' } = {}) {
  const seen = { opens: 0, lists: 0, calls: [] };
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      if (req.method === 'DELETE') return res.writeHead(200).end('{}');
      const msg = JSON.parse(text);
      const answer = (result, headers = {}) => res.writeHead(200, { 'content-type': 'application/json', ...headers }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      // True when the mood took the request, so that no answer follows.
      const moody = how => {
        if (how === 'cut') req.socket.destroy();
        if (how === 'away') res.writeHead(503, { 'content-type': 'text/plain' }).end('no healthy upstream');
        if (how === 'broken') res.writeHead(500, { 'content-type': 'text/plain' }).end('internal error');
        return how === 'cut' || how === 'away' || how === 'broken' || how === 'hang';
      };
      if (msg.method === 'notifications/initialized') return res.writeHead(202).end();
      if (msg.method === 'initialize') return moody(opens(++seen.opens)) || answer({}, { 'mcp-session-id': 'one' });
      if (msg.method === 'tools/list') return moody(lists(++seen.lists)) || answer({ tools: MOODY_TOOLS });
      seen.calls.push(msg.params.name);
      return moody(fate(seen.calls.length, msg.params.name)) || answer({ content: [{ type: 'text', text: JSON.stringify({ tool: msg.params.name, call: seen.calls.length }) }] });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    seen,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Runs `body` with a moody gateway and a client for it that keeps its log lines. */
async function withMoodyGateway(moods, options, body) {
  const gateway = await moodyGateway(moods.fate, moods);
  const lines = [];
  const client = createMcpClient(gateway.url, { repeatMs: 1, waitMs: 0, log: line => lines.push(line), ...options });
  try {
    await body({ client, seen: gateway.seen, lines });
  } finally {
    gateway.close();
  }
}

const LOST = /: the connection was lost \((ECONNRESET|UND_ERR_SOCKET)\); asking again$/;

test('a tool that only reads is asked again when its gateway goes away in the middle, twice at most', async () => {
  // A gateway that is moved while the tool reads: the third try has the answer.
  await withMoodyGateway({ fate: n => (n <= 2 ? 'cut' : 'ok') }, {}, async ({ client, seen, lines }) => {
    assert.deepEqual(await client.json('read_thing', { id: 1 }), { tool: 'read_thing', call: 3 });
    assert.equal(seen.lists, 1, 'what the server lists as read-only is asked for once, at the first failure');
    assert.equal(lines.length, 2);
    for (const line of lines) assert.match(line, new RegExp(`^read_thing${LOST.source}`));
    // And once it is known, not asked for again.
    await client.call('read_thing', {});
    assert.equal(seen.lists, 1);
  });

  await withMoodyGateway({ fate: () => 'cut' }, {}, async ({ client, seen }) => {
    const err = await client.call('read_thing', {}).then(() => null, e => e);
    assert.match(err.message, /fetch failed/);
    assert.deepEqual([err.tool, err.repeated], ['read_thing', 2], 'the error says which tool, and that it was asked again');
    assert.deepEqual(seen.calls, ['read_thing', 'read_thing', 'read_thing']);
  });

  // A 500 is the gateway failing, not a gateway that is away: asked again,
  // it would fail the same way.
  await withMoodyGateway({ fate: () => 'broken' }, {}, async ({ client, seen, lines }) => {
    const err = await client.call('read_thing', {}).then(() => null, e => e);
    assert.equal(err.status, 500);
    assert.deepEqual([seen.calls, lines], [['read_thing'], []]);
  });

  // Something in between that answers for a gateway that is not behind it.
  await withMoodyGateway({ fate: n => (n === 1 ? 'away' : 'ok') }, {}, async ({ client, lines }) => {
    assert.deepEqual(await client.json('read_thing', {}), { tool: 'read_thing', call: 2 });
    assert.deepEqual(lines, ['read_thing: the answer was 503; asking again']);
  });

  // No answer in time: each try waits the whole timeout, so one more, not two.
  await withMoodyGateway({ fate: () => 'hang' }, { timeoutMs: 40 }, async ({ client, seen, lines }) => {
    const err = await client.call('read_thing', {}).then(() => null, e => e);
    assert.equal(err.name, 'TimeoutError');
    assert.equal(seen.calls.length, 2);
    assert.deepEqual(lines, ['read_thing: no answer in time; asking again']);
  });

  await withMoodyGateway({ fate: () => 'cut' }, { repeats: 0 }, async ({ client, seen }) => {
    await assert.rejects(client.call('read_thing', {}), /fetch failed/);
    assert.equal(seen.calls.length, 1, 'a client told not to repeat does not');
  });
});

test('a tool that may have run is never asked twice, unless its caller says that twice does no harm', async () => {
  for (const mood of ['cut', 'away', 'hang']) {
    await withMoodyGateway({ fate: () => mood }, { timeoutMs: 40 }, async ({ client, seen, lines }) => {
      // Listed as not read-only, and not listed either way.
      const sent = await client.call('send_thing', { to: 'Example_Person' }).then(() => null, e => e);
      await assert.rejects(client.call('plain_thing', {}));
      assert.equal(sent.tool, 'send_thing');
      assert.equal(sent.repeated, undefined);
      assert.deepEqual(seen.calls, ['send_thing', 'plain_thing'], `${mood}: one try each`);
      assert.deepEqual(lines, []);
    });
  }

  await withMoodyGateway({ fate: n => (n === 1 ? 'cut' : 'ok') }, {}, async ({ client, seen, lines }) => {
    assert.deepEqual(await client.json('send_thing', { path: 'Example_Folder/a.pdf' }, { repeat: true }), { tool: 'send_thing', call: 2 });
    assert.equal(seen.lists, 0, 'the caller said so: the list is not needed');
    assert.match(lines[0], new RegExp(`^send_thing${LOST.source}`));
  });

  // A list that cannot be had says nothing about the tool, and nothing is not yes.
  await withMoodyGateway({ fate: () => 'cut', lists: () => 'cut' }, {}, async ({ client, seen }) => {
    await assert.rejects(client.call('read_thing', {}), /fetch failed/);
    assert.deepEqual([seen.calls.length, seen.lists], [1, 3]);
  });
});

test('opening a session and listing the tools are asked again, whatever is called afterwards', async () => {
  await withMoodyGateway({ opens: n => (n === 1 ? 'cut' : 'ok'), lists: n => (n === 1 ? 'away' : 'ok') }, {}, async ({ client, seen, lines }) => {
    assert.deepEqual((await client.tools()).map(t => t.name), ['read_thing', 'send_thing', 'plain_thing']);
    assert.deepEqual([seen.opens, seen.lists], [2, 2]);
    assert.match(lines[0], new RegExp(`^initialize${LOST.source}`));
    assert.equal(lines[1], 'tools/list: the answer was 503; asking again');
  });

  // The session could not be opened in three tries: a tool that sends is not
  // tried on top of that, and one that reads is not tried three times three.
  await withMoodyGateway({ opens: () => 'cut' }, {}, async ({ client, seen }) => {
    await assert.rejects(client.call('send_thing', {}), /fetch failed/);
    assert.equal(seen.opens, 3);
    await assert.rejects(client.call('read_thing', {}, { repeat: true }), /fetch failed/);
    assert.equal(seen.opens, 6);
    assert.deepEqual(seen.calls, []);
  });
});

test('a job whose gateway goes away while it reads still gets its answer, and both logs say what happened', async () => {
  const gateway = await moodyGateway(n => (n === 1 ? 'cut' : 'ok'));
  const { recipesDir, dataDir } = dirs({ reads: 'export default async ctx => (await ctx.mcp("moody").call("read_thing", {})).text;\n' });
  const said = [];
  try {
    const run = await runJob({ name: 'reads', recipesDir, dataDir, env: {}, anthropic: null, gateways: { moody: gateway.url }, repeatMs: 1, podLog: (message, fields) => said.push([message, fields.level, fields.gateway, fields.recipe]) });
    assert.equal(run.status, 'succeeded');
    assert.equal(read(dataDir, 'reads', run.id, 'result.md'), '{"tool":"read_thing","call":2}\n');
    assert.match(read(dataDir, 'reads', run.id, 'run.log'), /Z read_thing: the connection was lost \((ECONNRESET|UND_ERR_SOCKET)\); asking again\n/);
    const line = said.find(([message]) => /asking again/.test(message));
    assert.deepEqual(line.slice(1), ['warn', 'moody', 'reads']);
  } finally {
    gateway.close();
  }
});

test('a question waits for a model proxy that is not there yet, and for no other failure', async () => {
  // A port nothing listens on: the proxy's pod is starting again.
  const placeholder = createServer();
  placeholder.listen(0, '127.0.0.1');
  await once(placeholder, 'listening');
  const { port } = placeholder.address();
  placeholder.close();
  await once(placeholder, 'close');

  const { recipesDir, dataDir } = dirs({ asks: 'export default async ctx => ctx.ask({ prompt: "Sag etwas." });\n' });
  // The SDK as a job has it, without its own tries, which only take time here.
  const anthropic = new Anthropic({ apiKey: 'placeholder', baseURL: `http://127.0.0.1:${port}`, maxRetries: 0, timeout: 10_000 });
  let model = null;
  const up = Promise.withResolvers();
  const podLog = message => {
    if (!/^could not reach the model proxy/.test(message) || model) return;
    model = spawn(process.execPath, [fixture('fake-llm.mjs')], { env: { ...process.env, FAKE_LLM_PORT: String(port), FAKE_LLM_REPLY: 'Da bin ich.', FAKE_LLM_REQUIRE_KEY: '' } });
    model.stdout.once('data', () => up.resolve());
  };
  try {
    const run = await runJob({ name: 'asks', recipesDir, dataDir, env: {}, anthropic, retryMs: 20, askWaitMs: 30_000, podLog });
    await up.promise;
    assert.deepEqual([run.status, run.error], ['succeeded', null]);
    assert.equal(read(dataDir, 'asks', run.id, 'result.md'), 'Da bin ich.\n');
    assert.equal(read(dataDir, 'asks', run.id, 'run.log').match(/could not reach the model proxy \(ECONNREFUSED\), trying again/g).length, 1);
  } finally {
    model?.kill();
  }

  // The same shape as the SDK's error, for the two ways the waiting ends.
  const refused = () => Object.assign(new Error('Connection error.'), { cause: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) });
  let tries = 0;
  const never = await runJob({ name: 'asks', recipesDir, dataDir, env: {}, anthropic: { messages: { create: async () => { tries += 1; throw refused(); } } }, retryMs: 5, askWaitMs: 40 });
  assert.deepEqual([never.status, never.error], ['failed', 'Connection error.']);
  assert.ok(tries >= 2, 'it kept asking for as long as it was given');

  let answered = 0;
  const overloaded = await runJob({ name: 'asks', recipesDir, dataDir, env: {}, anthropic: { messages: { create: async () => { answered += 1; throw Object.assign(new Error('529 overloaded'), { status: 529 }); } } }, retryMs: 5, askWaitMs: 1000 });
  assert.deepEqual([overloaded.status, overloaded.error, answered], ['failed', '529 overloaded', 1], 'what reached the proxy is the SDK\'s to repeat, not the job\'s');
});

test('a job reads the QR code on a PDF and keeps a file with its run', async () => {
  // The sample bill of the QR-bill guidelines (public test values).
  const pdf = qrPdf(['SPC', '0200', '1', 'CH4431999123000889012', 'S', 'Example Robert Schneider AG', 'Rue du Lac', '1268', '2501', 'Biel', 'CH', '', '', '', '', '', '', '', '1949.75', 'CHF', 'S', 'Example Pia-Maria Rutschmann-Schnyder', 'Grosse Marktgasse', '28', '9400', 'Rorschach', 'CH', 'QRR', '210000000003139471430009017', 'Order of 15 June', 'EPD'].join('\n'));
  const { recipesDir, dataDir } = dirs({ pay: `export default async function (ctx) {
  const codes = await ctx.qr(Buffer.from(ctx.params.pdf, 'base64'));
  const none = await ctx.qr(Buffer.from(ctx.params.blank, 'base64'));
  const [read] = await ctx.bills(Buffer.from(ctx.params.pdf, 'base64'));
  const file = ctx.paymentFile({ debtor: { name: 'Example Debtor', iban: 'CH9300762011623852957' }, messageId: 'M-1', payments: [{ bill: read.bill, date: '2026-10-31', id: 'P-1' }] });
  ctx.log('bill ' + read.bill.amount + ' ' + (file.includes('<InstdAmt Ccy="CHF">1949.75</InstdAmt>') ? 'in the file' : 'missing'));
  ctx.log('no bills on a blank page: ' + (await ctx.bills(Buffer.from(ctx.params.blank, 'base64'))).length);
  ctx.attach('codes.txt', codes.join('\\n---\\n'));
  ctx.attach('codes.txt', codes.join('\\n===\\n'));
  ctx.attach('pain.xml', '<x/>', 'application/xml');
  for (const [n, t] of [['../x', 'text/plain'], ['ok.txt', 'text/html']]) {
    try { ctx.attach(n, 'x', t); } catch (err) { ctx.log('refused ' + err.message); }
  }
  return [codes.length, none.length, codes[0].split('\\n')[3], ctx.runLink].join(' ');
}
` });
  const blank = blankPdf();
  const run = await runJob({ name: 'pay', recipesDir, dataDir, params: { pdf: pdf.toString('base64'), blank: blank.toString('base64') }, anthropic: null, env: { PUBLIC_ORIGIN: 'https://chores.example/' } });
  assert.equal(run.status, 'succeeded', run.error);
  assert.equal(read(dataDir, 'pay', run.id, 'result.md').trim(), `1 0 CH4431999123000889012 https://chores.example/recipes/pay/runs/${run.id}`);
  assert.deepEqual(run.files, [{ name: 'codes.txt', type: 'text/plain', bytes: run.files[0].bytes }, { name: 'pain.xml', type: 'application/xml', bytes: 4 }], 'the second codes.txt replaced the first');
  assert.match(read(dataDir, 'pay', run.id, 'files/codes.txt'), /^SPC\n0200\n1\nCH4431999123000889012/);
  assert.doesNotMatch(read(dataDir, 'pay', run.id, 'files/codes.txt'), /---/);
  const logText = read(dataDir, 'pay', run.id, 'run.log');
  assert.match(logText, /refused not a file name for a run: \.\.\/x/);
  assert.match(logText, /bill 1949\.75 in the file/);
  assert.match(logText, /no bills on a blank page: 0/);
  assert.match(logText, /refused not a type a run keeps: text\/html/);
});


test('the QR reader refuses a huge PDF, reads every page, and a run keeps at most 20 files', async () => {
  const { recipesDir, dataDir } = dirs({ limits: `export default async function (ctx) {
  const out = [];
  out.push((await ctx.qr(Buffer.from(ctx.params.pdf, 'base64'))).join('+'));
  try { await ctx.qr(Buffer.alloc(26 * 1024 * 1024)); } catch (err) { out.push(err.message); }
  try { for (let i = 0; i < 21; i++) ctx.attach('f' + i + '.txt', 'x'); } catch (err) { out.push(err.message); }
  ctx.attach('f0.txt', 'replaced, not a 21st');
  return out.join('\\n');
}
` });
  const run = await runJob({ name: 'limits', recipesDir, dataDir, params: { pdf: twoCodes().toString('base64') }, anthropic: null });
  assert.equal(run.status, 'succeeded', run.error);
  assert.deepEqual(read(dataDir, 'limits', run.id, 'result.md').trim().split('\n'), [
    'first code+second code',
    'a PDF of 27262976 bytes is over the 26214400 the QR reader takes',
    'a run keeps at most 20 files',
  ]);
  assert.equal(run.files.length, 20);
  assert.equal(readdirSync(join(dataDir, 'runs', 'limits', run.id, 'files')).length, 20, 'the refused 21st was never written');
  assert.match(read(dataDir, 'limits', run.id, 'run.log'), /drawing 2 pages took \d+ ms/, 'drawing is given room per page, so the log has to know how many there are');
});

test('a hole in the report ends the run as degraded, and says what is missing', async () => {
  const { recipesDir, dataDir } = dirs({ holes: `export default async function (ctx) {
  ctx.problem('25.08.2026: the QR code could not be read');
  return 'The two letters that could be read.';
}
` });
  const run = await runJob({ name: 'holes', recipesDir, dataDir, anthropic: null });
  assert.equal(run.status, 'degraded', 'a run that could not do part of its work is not a run that went well');
  assert.deepEqual(run.problems, ['25.08.2026: the QR code could not be read']);
  assert.match(read(dataDir, 'holes', run.id, 'run.log'), /problem: 25\.08\.2026: the QR code could not be read/);
  assert.equal(read(dataDir, 'holes', run.id, 'result.md').trim(), 'The two letters that could be read.', 'the report it did write is kept');
});

test('a program that fails says why, not only that it was run', async () => {
  // poppler's wording is its own and moves between versions; what this holds
  // to is that the exit code and what the program said both reach the job.
  const { recipesDir, dataDir } = dirs({ broken: `export default async function (ctx) {
  try { await ctx.qr(Buffer.from('not a PDF at all')); } catch (err) { return err.message; }
  return 'no error';
}
` });
  const run = await runJob({ name: 'broken', recipesDir, dataDir, anthropic: null });
  const said = read(dataDir, 'broken', run.id, 'result.md').trim();
  assert.match(said, /^pdfinfo: exit \d+: \S/, said);
  assert.doesNotMatch(said, /Command failed/, 'Node’s own first line only repeats the command line');
});

test('the QR reader loads from the package, never from a network', () => {
  // A process in which any fetch fails: the reader must still read.
  const script = `globalThis.fetch = () => { throw new Error('a network call was made'); };
const { mkdtempSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const { runJob } = await import(${JSON.stringify(new URL('../src/run/job.mjs', import.meta.url).href)});
const { qrPdf } = await import(${JSON.stringify(new URL('./fixtures/pdf.mjs', import.meta.url).href)});
const { writeFileSync, mkdirSync, readFileSync } = await import('node:fs');
const root = mkdtempSync(join(tmpdir(), 'aemtli-offline-'));
mkdirSync(join(root, 'r'));
writeFileSync(join(root, 'r', 'q.mjs'), 'export default async ctx => (await ctx.qr(Buffer.from(ctx.params.pdf, "base64"))).join();');
const run = await runJob({ name: 'q', recipesDir: join(root, 'r'), dataDir: join(root, 'd'), params: { pdf: qrPdf('offline').toString('base64') }, anthropic: null, fetchImpl: globalThis.fetch });
console.log(run.status, readFileSync(join(root, 'd', 'runs', 'q', run.id, 'result.md'), 'utf8').trim(), run.error ?? '');`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }).trim();
  assert.equal(out, 'succeeded offline');
});

test('a card a job keeps carries the address to look it up, from KANBAN_PUBLIC_URL', async () => {
  const gw = mkdtempSync(join(tmpdir(), 'aemtli-jobkanban-'));
  writeFileSync(join(gw, 'policy.yaml'), 'allow: [kanban_*]\n');
  writeFileSync(join(gw, 'token'), 'gateway-token-for-the-tests-0123456789');
  const { gateway, servers } = await startGateway({
    MCP_COMMAND: JSON.stringify([process.execPath, fixture('fake-kanban-mcp.mjs')]), POLICY_FILE: join(gw, 'policy.yaml'),
    ADMIN_TOKEN_FILE: join(gw, 'token'), STATE_DIR: join(gw, 'state'), PORT: '0', ADMIN_PORT: '0', HOST: '127.0.0.1', PATH: process.env.PATH,
  }, { log: () => {} });
  try {
    const { recipesDir, dataDir } = dirs({ card: 'export default async ctx => JSON.stringify(await ctx.cards().ensure("epost-1", { title: "Rechnung" }));\n' });
    const gateways = { kanban: `http://127.0.0.1:${servers[0].address().port}/mcp` };
    const withUrl = await runJob({ name: 'card', recipesDir, dataDir, gateways, anthropic: null, env: { KANBAN_PUBLIC_URL: 'https://kanban.example' } });
    assert.equal(withUrl.status, 'succeeded', withUrl.error);
    assert.deepEqual(JSON.parse(read(dataDir, 'card', withUrl.id, 'result.md')), { id: 1, created: true, archived: false, url: 'https://kanban.example/b/aemtli#card-1' });
    // Without the setting the card is still kept, and says it has no address.
    const without = await runJob({ name: 'card', recipesDir, dataDir, gateways, anthropic: null, env: {} });
    assert.equal(JSON.parse(read(dataDir, 'card', without.id, 'result.md')).url, null);
  } finally {
    await gateway.close();
    for (const s of servers) s.close();
  }
});

test('a job that logs too much has its run.log cut at 8 MB, once, and still says why it failed', async () => {
  const { recipesDir, dataDir } = dirs({ chatty: `export default async function (ctx) {
  const line = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 10; i++) ctx.log(line);
  throw new Error('too chatty');
}
` });
  const run = await runJob({ name: 'chatty', recipesDir, dataDir, env: {} });
  assert.equal(run.status, 'failed');
  const log = read(dataDir, 'chatty', run.id, 'run.log');
  assert.ok(Buffer.byteLength(log) <= 8 * 1024 * 1024, `${log.length} bytes`);
  assert.equal(log.match(/\[log cut at 8 MB\]/g)?.length, 1);
  assert.match(log, /failed: Error: too chatty/, 'why it failed is still at the end');
});

test('a job run whose pod died is closed as failed when the next run starts', async () => {
  const { recipesDir, dataDir } = dirs({ quiet: 'export default async function () { return \'ok\'; }\n' });
  const first = await runJob({ name: 'quiet', recipesDir, dataDir, env: {} });
  // As the pod left it when it was killed mid-run.
  writeFileSync(join(dataDir, 'runs', 'quiet', first.id, 'run.json'), JSON.stringify({ ...first, status: 'running' }));
  const second = await runJob({ name: 'quiet', recipesDir, dataDir, env: {} });
  assert.equal(second.status, 'succeeded');
  const dead = JSON.parse(read(dataDir, 'quiet', first.id, 'run.json'));
  assert.equal(dead.status, 'failed');
  assert.match(dead.error, /pod was most likely killed/);
});
