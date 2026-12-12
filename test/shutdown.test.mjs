import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, Agent } from 'node:http';
import { connect } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout, clearTimeout } from 'node:timers';
import { stopOnSignal, inFlight, wantsStream, graceMs } from '../src/shutdown.mjs';
import { createMcpClient } from '../src/run/mcp-client.mjs';

const BIN = fileURLToPath(new URL('../bin/aemtli.mjs', import.meta.url));
const FAKE_MCP = fileURLToPath(new URL('./fixtures/fake-mcp.mjs', import.meta.url));

/**
 * Runs the command as a pod would. `said(pattern)` resolves with the first
 * log line whose message matches, `ended` with the exit code and every line.
 * A test that fails leaves nothing running: what it started is ended with
 * it, so the run fails there instead of waiting for a process nobody stops.
 */
function command(t, args, env) {
  const child = spawn(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, HOST: '127.0.0.1', ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const lines = [];
  const waiting = [];
  let rest = '';
  // How the command ended, once it has. A line it had not said by then will
  // not come, so whoever waits for one is told instead of waiting for good.
  let over = null;
  const never = pattern => new Error(`${over} before it said ${pattern}; it said: ${lines.map(line => line.message).join(' | ')}`);
  child.on('close', (code, signal) => {
    over = `the command ended (${code ?? signal})`;
    for (const w of waiting.splice(0)) w.reject(never(w.pattern));
  });
  child.stdout.on('data', chunk => {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop();
    for (const part of parts.filter(Boolean)) {
      const line = JSON.parse(part);
      lines.push(line);
      for (const w of waiting.filter(x => x.pattern.test(line.message))) {
        waiting.splice(waiting.indexOf(w), 1);
        w.resolve(line);
      }
    }
  });
  return {
    said(pattern) {
      const had = lines.find(line => pattern.test(line.message));
      if (had) return Promise.resolve(had);
      if (over) return Promise.reject(never(pattern));
      return new Promise((resolve, reject) => { waiting.push({ pattern, resolve, reject }); });
    },
    stop: () => child.kill('SIGTERM'),
    ended: new Promise(resolve => { child.on('close', (code, signal) => resolve({ code, signal, lines })); }),
  };
}

/** Listens on a free port until the test is over; resolves with the server's address as a URL. */
async function listen(t, server) {
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

/** A stand-in for `process`: takes signals, and says when it was told to exit. */
function fakeProcess() {
  const proc = new EventEmitter();
  const { promise, resolve } = Promise.withResolvers();
  proc.exits = [];
  proc.exit = code => {
    proc.exits.push(code);
    resolve(code);
  };
  proc.exited = promise;
  return proc;
}

/** An agent that keeps one connection and uses it again, as a job's client does. */
function keepAlive(t) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  return agent;
}

/** One GET over `agent`; resolves with the headers and the body once the answer is whole. */
function get(agent, url) {
  return new Promise((resolve, reject) => {
    const req = request(url, { agent }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ headers: res.headers, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/** A logger that keeps its lines as [message, fields]. */
function lines() {
  const kept = [];
  const log = (message, fields = {}) => kept.push([message, fields]);
  return { kept, log };
}

test('told to stop, a server refuses new calls, finishes the one it is answering, and only then exits', async t => {
  const release = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    await release.promise;
    res.end('the whole answer');
  });
  const url = await listen(t, server);
  const proc = fakeProcess();
  const { kept, log } = lines();
  const order = [];
  stopOnSignal({ servers: [server], graceMs: 60_000, log, close: () => { order.push(`closed with ${proc.exits.length} exits`); }, proc });

  const answer = fetch(`${url}/slow`).then(res => res.text());
  await once(server, 'request');
  proc.emit('SIGTERM');
  await assert.rejects(fetch(`${url}/new`), err => err.cause?.code === 'ECONNREFUSED', 'a new call is refused, which its caller tries again');
  assert.deepEqual(proc.exits, [], 'not gone while a call is being answered');
  assert.deepEqual(kept[0], ['SIGTERM: no new calls, 1 to finish', { signal: 'SIGTERM', inFlight: 1 }]);

  release.resolve();
  assert.equal(await answer, 'the whole answer');
  assert.equal(await proc.exited, 0);
  assert.deepEqual(order, ['closed with 0 exits'], 'what is behind the server is put away after the call, before the exit');
  const [message, fields] = kept.at(-1);
  assert.equal(message, 'stopped');
  assert.deepEqual([fields.signal, fields.cut, fields.level], ['SIGTERM', 0, undefined]);
  assert.equal(server.listening, false);
});

test('a call that does not finish within the grace period is cut, and the line says so', async t => {
  const server = createServer(() => { /* never answers */ });
  const sockets = [];
  server.on('connection', socket => sockets.push(socket));
  const url = await listen(t, server);
  const proc = fakeProcess();
  const { kept, log } = lines();
  let connectedWhenPutAway;
  stopOnSignal({ servers: [server], graceMs: 40, log, close: () => { connectedWhenPutAway = sockets.every(socket => !socket.destroyed); }, proc });

  const answer = fetch(`${url}/hangs`);
  await once(server, 'request');
  proc.emit('SIGTERM');
  assert.equal(await proc.exited, 0);
  await assert.rejects(answer, /fetch failed/);
  assert.equal(connectedWhenPutAway, true, 'what is behind the server goes first, so that it can still say why the call failed');
  const [message, fields] = kept.at(-1);
  assert.equal(message, 'stopped after 0 s with 1 unfinished');
  assert.deepEqual([fields.cut, fields.level], [1, 'warn']);
});

test('a stream that never ends by itself is not waited for, and is ended', async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': hello\n\n');
  });
  const url = await listen(t, server);
  const proc = fakeProcess();
  const { kept, log } = lines();
  stopOnSignal({ servers: [{ server, counts: req => !wantsStream(req) }], graceMs: 60_000, log, proc });

  // What a page's EventSource sends. An MCP client accepts a stream as well
  // as JSON, which is not asking for one.
  assert.equal(wantsStream({ method: 'GET', headers: { accept: 'text/event-stream' } }), true);
  assert.equal(wantsStream({ method: 'GET', headers: { accept: 'application/json, text/event-stream' } }), false);
  assert.equal(wantsStream({ method: 'GET', headers: {} }), false);
  assert.equal(wantsStream({ method: 'POST', headers: { accept: 'text/event-stream' } }), false, 'a call that changes something is waited for, whatever it accepts');
  const res = await fetch(`${url}/events`, { headers: { accept: 'text/event-stream' } });
  const reader = res.body.getReader();
  await reader.read();
  proc.emit('SIGINT');
  assert.equal(await proc.exited, 0, 'at once, not after the grace period');
  assert.deepEqual(kept.map(([message]) => message), ['SIGINT: no new calls', 'stopped']);
  // The page's stream ends, and the page connects to the next pod.
  await assert.rejects((async () => { while (!(await reader.read()).done); throw new Error('ended'); })(), /terminated|ended/);
});

test('an answer given while stopping is the last on its connection, so the next call is refused and not taken', async t => {
  const release = Promise.withResolvers();
  const seen = [];
  const server = createServer(async (req, res) => {
    seen.push(req.url);
    await release.promise;
    res.end('the whole answer');
  });
  const url = await listen(t, server);
  const proc = fakeProcess();
  stopOnSignal({ servers: [server], graceMs: 60_000, proc });
  const agent = keepAlive(t);

  const first = get(agent, `${url}/first`);
  await once(server, 'request');
  proc.emit('SIGTERM');
  release.resolve();
  const answer = await first;
  assert.deepEqual([answer.body, answer.headers.connection], ['the whole answer', 'close']);
  // Over the connection it had, this would be one more call for a server
  // that is on its way out.
  await assert.rejects(get(agent, `${url}/second`), { code: 'ECONNREFUSED' });
  assert.deepEqual(seen, ['/first']);
  assert.equal(await proc.exited, 0);
});

test('the wait is over when no server is answering at the same moment, not when each was idle once', async t => {
  // One server with a stream that is not waited for, one with a slow call.
  let stream;
  const lateRelease = Promise.withResolvers();
  const withStream = createServer(async (req, res) => {
    if (req.url === '/stream') {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return void res.write(': hello\n\n');
    }
    await lateRelease.promise;
    res.end('the late answer');
  });
  const slowRelease = Promise.withResolvers();
  const slow = createServer(async (req, res) => {
    await slowRelease.promise;
    res.end('the slow answer');
  });
  const streamUrl = await listen(t, withStream);
  const slowUrl = await listen(t, slow);
  const proc = fakeProcess();
  const { kept, log } = lines();
  stopOnSignal({ servers: [{ server: withStream, counts: req => req.url !== '/stream' }, slow], graceMs: 60_000, log, proc });
  const agent = keepAlive(t);

  const streamed = get(agent, `${streamUrl}/stream`);
  await once(withStream, 'request');
  const slowAnswer = get(keepAlive(t), `${slowUrl}/slow`);
  await once(slow, 'request');
  proc.emit('SIGTERM');
  // The stream ends and its connection is still there. The next call over it
  // is one the server takes although it is stopping.
  const taken = once(withStream, 'request');
  stream.end();
  await streamed;
  const late = get(agent, `${streamUrl}/late`);
  await taken;
  slowRelease.resolve();
  assert.equal((await slowAnswer).body, 'the slow answer');
  assert.deepEqual(proc.exits, [], 'one server is done, the other is answering again');
  lateRelease.resolve();
  const answer = await late;
  assert.deepEqual([answer.body, answer.headers.connection], ['the late answer', 'close'], 'whole, and the last over that connection');
  assert.equal(await proc.exited, 0);
  assert.deepEqual([kept.at(-1)[0], kept.at(-1)[1].cut], ['stopped', 0]);
});

test('once nothing is being answered, no call is taken while what is behind the servers is put away', async t => {
  const release = Promise.withResolvers();
  const seen = [];
  const server = createServer(async (req, res) => {
    seen.push(req.url);
    // An answer that is on its way before the stop: its connection stays
    // open for a next call, as the first lines of the answer said it would.
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('the first half, ');
    await release.promise;
    res.end('the second');
  });
  const url = await listen(t, server);
  const proc = fakeProcess();
  const closing = Promise.withResolvers();
  const closed = Promise.withResolvers();
  stopOnSignal({ servers: [server], graceMs: 60_000, closeMs: 60_000, close: () => { closing.resolve(); return closed.promise; }, proc });
  const agent = keepAlive(t);

  const first = get(agent, `${url}/first`);
  await once(server, 'request');
  proc.emit('SIGTERM');
  release.resolve();
  const answer = await first;
  assert.deepEqual([answer.body, answer.headers.connection], ['the first half, the second', 'keep-alive']);
  await closing.promise;
  await assert.rejects(get(agent, `${url}/second`));
  assert.deepEqual(seen, ['/first']);
  closed.resolve();
  assert.equal(await proc.exited, 0);
});

test('a server that counts a call until it is answered finishes one whose caller has gone', async t => {
  const release = Promise.withResolvers();
  const order = [];
  // It answers once the call has arrived whole and its work is done.
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      await release.promise;
      order.push('answered');
      res.end('to nobody');
    });
  });
  const url = await listen(t, server);
  const proc = fakeProcess();
  const { kept, log } = lines();
  stopOnSignal({ servers: [{ server, untilAnswered: true }], graceMs: 60_000, log, close: () => { order.push('put away'); }, proc });
  const flight = inFlight(server, undefined, { untilAnswered: true });
  /** Sends `body` of a call that says it is ten bytes long, and hangs up once the server has it. */
  const hangUpAfter = async body => {
    const caller = request(`${url}/tool`, { method: 'POST', headers: { 'content-length': 10 } });
    caller.on('error', () => {});
    caller.write(body);
    const [req, res] = await once(server, 'request');
    if (body.length === 10 && !req.complete) await once(req, 'end');
    const hungUp = once(res, 'close');
    caller.destroy();
    await hungUp;
  };

  // A caller that went before all of its call had arrived: nothing was
  // started for it, and nothing is waited for.
  await hangUpAfter('{"a":');
  assert.equal(flight.busy(), 0);
  // One that went while its call was being worked on.
  await hangUpAfter('{"a":"bc"}');
  assert.equal(flight.busy(), 1);
  proc.emit('SIGTERM');
  assert.deepEqual(kept[0], ['SIGTERM: no new calls, 1 to finish', { signal: 'SIGTERM', inFlight: 1 }]);
  release.resolve();
  assert.equal(await proc.exited, 0);
  assert.deepEqual(order, ['answered', 'put away'], 'what is behind the server goes after the work, not under it');
  assert.equal(kept.at(-1)[1].cut, 0);

  // A handler that answers at once, in the same breath as it is called.
  const quick = createServer((req, res) => res.end('at once'));
  const quickFlight = inFlight(quick, undefined, { untilAnswered: true });
  assert.equal((await get(keepAlive(t), await listen(t, quick))).body, 'at once');
  assert.equal(quickFlight.busy(), 0);

  // An answer that is ended is not over before its caller has all of it:
  // here the caller does not read yet, and 32 MB do not fit in between.
  const ended = Promise.withResolvers();
  const big = createServer(async (req, res) => {
    await null;
    res.end(Buffer.alloc(32 * 1024 * 1024, 'a'));
    ended.resolve();
  });
  const bigFlight = inFlight(big, undefined, { untilAnswered: true });
  const reader = connect(new URL(await listen(t, big)).port, '127.0.0.1');
  t.after(() => reader.destroy());
  reader.pause();
  reader.write('GET / HTTP/1.1\r\nhost: example\r\nconnection: close\r\n\r\n');
  await ended.promise;
  assert.equal(bigFlight.busy(), 1);
  reader.resume();
  await bigFlight.idle();
});

test('what cannot be put away does not keep the process, and a second signal ends it at once', async t => {
  const server = createServer((req, res) => res.end('ok'));
  await listen(t, server);
  const proc = fakeProcess();
  const { kept, log } = lines();
  // What will not go keeps the event loop, as a child process that hangs
  // does. Nothing else here would: the timers under test are not ref'ed, and
  // a test whose event loop runs dry is ended as one that never finished.
  const stuck = setTimeout(() => {}, 2000);
  t.after(() => clearTimeout(stuck));
  stopOnSignal({ servers: [server], closeMs: 20, close: () => new Promise(() => {}), log, proc });
  proc.emit('SIGTERM');
  assert.equal(await proc.exited, 0);

  const failing = fakeProcess();
  const other = createServer((req, res) => res.end('ok'));
  await listen(t, other);
  stopOnSignal({ servers: [other], close: () => { throw new Error('the child would not go'); }, log, proc: failing });
  failing.emit('SIGTERM');
  assert.equal(await failing.exited, 0);
  const said = kept.find(([message]) => message === 'could not close everything');
  assert.deepEqual([said[1].level, said[1].error.message], ['warn', 'the child would not go']);

  // Waiting for a call that hangs, and told again: gone.
  const hanging = createServer(() => {});
  const url = await listen(t, hanging);
  const twice = fakeProcess();
  stopOnSignal({ servers: [hanging], graceMs: 60_000, proc: twice });
  const answer = fetch(`${url}/hangs`).catch(() => 'cut');
  await once(hanging, 'request');
  twice.emit('SIGTERM');
  assert.deepEqual(twice.exits, []);
  twice.emit('SIGTERM');
  assert.deepEqual(twice.exits, [0]);
  hanging.closeAllConnections();
  assert.equal(await answer, 'cut');
});

test('responses are counted from the request to the end of the answer', async t => {
  const release = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    if (req.url === '/slow') await release.promise;
    res.end('ok');
  });
  const url = await listen(t, server);
  const flight = inFlight(server);
  assert.equal(flight.busy(), 0);
  await flight.idle();
  const slow = fetch(`${url}/slow`).then(res => res.text());
  await once(server, 'request');
  assert.equal(flight.busy(), 1);
  let idle = false;
  const waited = flight.idle().then(() => { idle = true; });
  assert.equal(await (await fetch(`${url}/quick`)).text(), 'ok');
  assert.equal(idle, false, 'one answered, one still open');
  release.resolve();
  await slow;
  await waited;
  assert.equal(flight.busy(), 0);
});

test('the grace period is 25 seconds unless STOP_GRACE_SECONDS says otherwise', () => {
  assert.equal(graceMs({}), 25_000);
  assert.equal(graceMs({ STOP_GRACE_SECONDS: '' }), 25_000);
  assert.equal(graceMs({ STOP_GRACE_SECONDS: '110' }), 110_000);
  assert.equal(graceMs({ STOP_GRACE_SECONDS: '0' }), 0);
  assert.throws(() => graceMs({ STOP_GRACE_SECONDS: 'soon' }), /STOP_GRACE_SECONDS must be a number of seconds/);
  assert.throws(() => graceMs({ STOP_GRACE_SECONDS: '-1' }), /STOP_GRACE_SECONDS/);
});

test('the model proxy, told to stop, passes on the answer it is waiting for and then goes', async t => {
  const release = Promise.withResolvers();
  const upstream = createServer(async (req, res) => {
    await release.promise;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"said":"the whole answer"}');
  });
  const dir = mkdtempSync(join(tmpdir(), 'aemtli-stop-'));
  writeFileSync(join(dir, 'key'), 'a-key-for-the-fake-upstream');
  const proxy = command(t, ['model-proxy'], { MODEL_UPSTREAM: await listen(t, upstream), MODEL_KEY_FILE: join(dir, 'key'), PORT: '0' });
  const port = (await proxy.said(/^model proxy on /)).message.match(/:(\d+) to /)[1];

  const answer = fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', body: '{}' }).then(res => res.text());
  await once(upstream, 'request');
  proxy.stop();
  assert.equal((await proxy.said(/^SIGTERM/)).inFlight, 1);
  release.resolve();
  assert.equal(await answer, '{"said":"the whole answer"}');
  const { code, lines: said } = await proxy.ended;
  assert.equal(code, 0);
  assert.deepEqual([said.at(-1).message, said.at(-1).cut], ['stopped', 0]);
});

test('a gateway, told to stop, lets the tool that is running finish before its server goes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aemtli-stop-'));
  writeFileSync(join(dir, 'policy.yaml'), 'allow: [read_*]\n');
  writeFileSync(join(dir, 'token'), 'an-admin-token-of-enough-length');
  const gateway = command(t, ['mcp-gateway'], {
    MCP_COMMAND: JSON.stringify([process.execPath, FAKE_MCP]),
    POLICY_FILE: join(dir, 'policy.yaml'),
    ADMIN_TOKEN_FILE: join(dir, 'token'),
    STATE_DIR: dir,
    PORT: '0',
    ADMIN_PORT: '0',
    GATEWAY_NAME: 'example',
  });
  const port = (await gateway.said(/^gateway for /)).message.match(/ on :(\d+),/)[1];
  const client = createMcpClient(`http://127.0.0.1:${port}/mcp`, { waitMs: 0 });

  const call = client.call('read_thing', { slowMs: 400 });
  await gateway.said(/^call read_thing$/);
  gateway.stop();
  assert.equal((await call).text, 'read_thing took its time', 'cut, it would be a call that may have run or not');
  const { code, lines: said } = await gateway.ended;
  assert.equal(code, 0);
  assert.deepEqual(said.slice(-3).map(line => [line.message, line.gateway]), [
    ['SIGTERM: no new calls, 1 to finish', 'example'],
    ['read_thing: ok', 'example'],
    ['stopped', 'example'],
  ]);
});

test('a gateway, told to stop, finishes the tool of a caller that has gone', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aemtli-stop-'));
  writeFileSync(join(dir, 'policy.yaml'), 'allow: [read_*]\n');
  writeFileSync(join(dir, 'token'), 'an-admin-token-of-enough-length');
  const gateway = command(t, ['mcp-gateway'], {
    MCP_COMMAND: JSON.stringify([process.execPath, FAKE_MCP]),
    POLICY_FILE: join(dir, 'policy.yaml'),
    ADMIN_TOKEN_FILE: join(dir, 'token'),
    STATE_DIR: dir,
    PORT: '0',
    ADMIN_PORT: '0',
    GATEWAY_NAME: 'example',
  });
  const port = (await gateway.said(/^gateway for /)).message.match(/ on :(\d+),/)[1];
  const post = (body, headers, signal) => fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    signal,
  });
  const opened = await post({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'aemtli-job', version: '1' } } });
  await opened.json();

  // The job's pod is ended in the middle of a call, and the gateway's is
  // told to stop right after.
  const caller = new AbortController();
  const call = post({ id: 2, method: 'tools/call', params: { name: 'read_thing', arguments: { slowMs: 400 } } }, { 'mcp-session-id': opened.headers.get('mcp-session-id') }, caller.signal);
  await gateway.said(/^call read_thing$/);
  caller.abort();
  await assert.rejects(call, { name: 'AbortError' });
  gateway.stop();
  const { code, lines: said } = await gateway.ended;
  assert.equal(code, 0);
  assert.deepEqual(said.slice(-3).map(line => line.message), ['SIGTERM: no new calls, 1 to finish', 'read_thing: ok', 'stopped']);
  assert.equal(said.at(-1).cut, 0);
});

test('the web UI, told to stop, closes both its ports and goes; a grace period that is no number stops the start', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aemtli-stop-'));
  mkdirSync(join(dir, 'recipes'));
  const notifyToken = 'a-notify-token-of-enough-length';
  writeFileSync(join(dir, 'token'), notifyToken);
  const env = {
    AUTH_MODE: 'none',
    DATA_DIR: join(dir, 'data'),
    RECIPES_DIR: join(dir, 'recipes'),
    PORT: '0',
    NOTIFY_PORT: '0',
    NOTIFY_TOKEN_FILE: join(dir, 'token'),
    // Never asked: /healthz needs no cluster.
    K8S_BASE_URL: 'http://127.0.0.1:9',
    K8S_NAMESPACE: 'example',
    K8S_TOKEN: 'none',
  };
  const web = command(t, ['web'], env);
  const notifyPort = (await web.said(/^notify port on /)).message.match(/on (\d+)$/)[1];
  const port = (await web.said(/ on 127\.0\.0\.1:\d+, auth none/)).message.match(/127\.0\.0\.1:(\d+),/)[1];
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  web.stop();
  const { code, lines: said } = await web.ended;
  assert.equal(code, 0);
  assert.equal(said.at(-1).message, 'stopped');
  for (const closed of [port, notifyPort]) {
    await assert.rejects(fetch(`http://127.0.0.1:${closed}/healthz`), err => err.cause?.code === 'ECONNREFUSED');
  }

  // A push a job is handing in when the pod is told to stop is taken to its
  // end: the notify port is waited for like the other one.
  const release = Promise.withResolvers();
  const ntfy = createServer(async (req, res) => {
    await release.promise;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":"1"}');
  });
  const pushing = command(t, ['web'], { ...env, NTFY_URL: await listen(t, ntfy), NTFY_TOPIC: 'chores', NTFY_TOKEN_FILE: join(dir, 'token') });
  const to = (await pushing.said(/^notify port on /)).message.match(/on (\d+)$/)[1];
  await pushing.said(/ on 127\.0\.0\.1:\d+, auth none/);
  const handed = fetch(`http://127.0.0.1:${to}/notify`, {
    method: 'POST',
    headers: { authorization: `Bearer ${notifyToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Done', message: 'three letters copied' }),
  }).then(res => res.json());
  await once(ntfy, 'request');
  pushing.stop();
  assert.equal((await pushing.said(/^SIGTERM/)).inFlight, 1);
  release.resolve();
  assert.equal(typeof (await handed).delivered, 'boolean', 'the job got its answer');
  const after = await pushing.ended;
  assert.deepEqual([after.code, after.lines.at(-1).message, after.lines.at(-1).cut], [0, 'stopped', 0]);

  // It ends by itself and never says that it stopped. Waiting for that line
  // fails with how the command ended, during its run and after it.
  const bad = command(t, ['web'], { ...env, STOP_GRACE_SECONDS: 'soon' });
  await assert.rejects(bad.said(/^stopped$/), /the command ended \(2\) before it said .*; it said: .*STOP_GRACE_SECONDS must be/);
  const refused = await bad.ended;
  await assert.rejects(bad.said(/^SIGTERM/), /the command ended \(2\) before it said/);
  assert.equal(refused.code, 2);
  assert.equal(refused.lines.at(-1).message, 'STOP_GRACE_SECONDS must be a number of seconds');
});
