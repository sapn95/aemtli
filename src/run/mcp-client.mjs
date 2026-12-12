// A small MCP client for jobs: Streamable HTTP to a gateway, JSON responses,
// one session per client. Enough to call tools; nothing else.

const PROTOCOL = '2025-06-18';
// Errors where the request never reached the gateway: nothing listening yet,
// or no address for it. A gateway restarts with every image bump and
// installs its server first, which takes a minute or more; a job that starts
// then waits for it instead of failing at once. Anything else (a reset, a
// timeout) may have reached it, and is not repeated.
const NOT_THERE = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

// A request that did reach the gateway and failed on the way may be asked
// again when asking twice does no harm: opening a session, listing the tools,
// a tool the server lists as read-only, and a call its caller says is safe to
// repeat. Then a gateway that is moved to another node in the middle of a run
// costs the run a few seconds. Any other call may have run, and a second
// letter sent or a second entry made is worse than a failed run.
//
// The connection ended before the answer was read:
const LOST = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'UND_ERR_SOCKET']);
// No answer in time. Each try waits the whole timeout, so this is asked once
// more and not twice.
const LATE = new Set(['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
// Something between the job and the gateway answered for it.
const AWAY = new Set([502, 503, 504]);

/** The first of an error and its causes for which `pick` gives something. */
function through(err, pick) {
  for (let e = err, depth = 0; e && depth < 4; e = e.cause, depth++) {
    const found = pick(e);
    if (found) return found;
  }
  return null;
}

/** The code of an error or of what caused it: fetch and the SDKs wrap the one that says why. */
export const codeOf = err => through(err, e => (typeof e.code === 'string' ? e.code : null));

/** True when the request never reached anything, so that making it again is safe whatever it was. */
export const notThere = err => NOT_THERE.has(codeOf(err));

/** Why a failure may pass by itself, as { words, late }, or null when it will not. */
function passing(err) {
  const code = codeOf(err);
  if (LOST.has(code)) return { words: `the connection was lost (${code})` };
  if (LATE.has(code) || through(err, e => e.name === 'TimeoutError')) return { words: 'no answer in time', late: true };
  if (AWAY.has(err?.status)) return { words: `the answer was ${err.status}` };
  return null;
}

/** The text of a tool result, joined. */
function textOf(result) {
  return (result?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
}

export function createMcpClient(url, {
  fetchImpl = fetch,
  timeoutMs = 130_000,
  clientName = 'aemtli-job',
  waitMs = 180_000,
  retryMs = 5000,
  // How often a request that is safe to repeat is asked again, and the pause
  // before the first of those; the pause doubles.
  repeats = 2,
  repeatMs = 2000,
  log = () => {},
} = {}) {
  let sessionId = null;
  let opening = null;
  let nextId = 1;
  // Which tools the server lists as read-only, asked for at the first call
  // that fails on the way.
  let readOnly = null;

  /** One fetch, repeated while the gateway is not there yet, for up to waitMs. */
  async function reach(init) {
    const until = Date.now() + waitMs;
    for (let attempt = 1; ; attempt++) {
      try {
        return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        if (!notThere(err) || Date.now() + retryMs > until) {
          if (notThere(err) && attempt > 1) throw new Error(`${url} was not reachable for ${Math.round(waitMs / 1000)} s: ${err.message} (${codeOf(err)})`, { cause: err });
          throw err;
        }
        if (attempt === 1) log(`${url} is not reachable (${codeOf(err)}); waiting for it`);
        await new Promise(r => setTimeout(r, retryMs));
      }
    }
  }

  async function post(message) {
    const res = await reach({
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify(message),
    });
    if (res.status === 202) return null;
    // An answer that broke off keeps why it did, for whoever may ask again.
    let broken;
    const body = await res.json().catch(err => {
      broken = err;
      return null;
    });
    if (!body) throw Object.assign(new Error(`${url} answered ${res.status} without JSON`, { cause: broken }), { status: res.status });
    if (!res.ok && !body.error) throw Object.assign(new Error(`${url} answered ${res.status}`), { status: res.status });
    return { body, status: res.status, session: res.headers.get('mcp-session-id') };
  }

  /**
   * Runs `ask`, and again after a pause when it failed in a way that may pass
   * and `safe` says that asking twice does no harm. An error that was asked
   * again already is not asked again by whoever catches it next.
   */
  async function patiently(what, ask, safe) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await ask();
      } catch (err) {
        const why = err.repeated ? null : passing(err);
        if (!why || attempt >= (why.late ? Math.min(1, repeats) : repeats) || !(await safe())) {
          throw attempt ? Object.assign(err, { repeated: attempt }) : err;
        }
        log(`${what}: ${why.words}; asking again`);
        await new Promise(r => setTimeout(r, repeatMs * 2 ** attempt));
      }
    }
  }
  const always = () => true;

  async function request(method, params) {
    const answer = await post({ jsonrpc: '2.0', id: nextId++, method, params });
    if (answer?.body?.error) {
      const err = new Error(`${method}: ${answer.body.error.message}`);
      err.status = answer.status;
      throw err;
    }
    return answer;
  }

  /** One session, however many calls ask for it at once. */
  function open() {
    if (sessionId) return Promise.resolve();
    opening ??= (async () => {
      const { session } = await patiently('initialize', () => request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: clientName, version: '1' } }), always);
      if (!session) throw new Error(`${url} gave no session`);
      sessionId = session;
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    })().finally(() => { opening = null; });
    return opening;
  }

  /** A request in the session; a session the gateway closed is opened again, once. */
  async function inSession(method, params) {
    await open();
    try {
      return await request(method, params);
    } catch (err) {
      if (err.status !== 404) throw err;
      sessionId = null;
      await open();
      return request(method, params);
    }
  }

  /** The server's tools, as it lists them. */
  async function tools() {
    return (await patiently('tools/list', () => inSession('tools/list', {}), always)).body.result.tools;
  }

  /**
   * Whether the server lists `name` as a tool that only reads. A list that
   * cannot be had says nothing, and nothing is not yes.
   */
  async function onlyReads(name) {
    try {
      readOnly ??= new Map((await tools()).map(t => [t.name, t.annotations?.readOnlyHint === true]));
    } catch {
      return false;
    }
    return readOnly.get(name) === true;
  }

  return {
    tools,
    /**
     * Calls a tool. Resolves with { text, isError, result }; a held call is
     * not an error, its text says it waits. A call that fails on the way is
     * asked again when the server lists the tool as read-only, or with
     * `repeat: true` for a call that is safe to make twice (the same file to
     * the same path, a card that is added once per reference).
     */
    async call(name, args = {}, { repeat = false } = {}) {
      // An error says which tool it was at, for whoever logs it by name only.
      const { result } = (await patiently(name, () => inSession('tools/call', { name, arguments: args }), () => repeat === true || onlyReads(name))
        .catch(err => { throw Object.assign(err, { tool: name }); })).body;
      return { text: textOf(result), isError: Boolean(result?.isError), result };
    },
    /** Calls a tool whose answer is JSON, and parses it. Throws on an error result. */
    async json(name, args = {}, options = {}) {
      const { text, isError } = await this.call(name, args, options);
      if (isError) throw Object.assign(new Error(`${name}: ${text.slice(0, 300)}`), { tool: name });
      try {
        return JSON.parse(text);
      } catch {
        throw Object.assign(new Error(`${name} did not answer JSON: ${text.slice(0, 200)}`), { tool: name });
      }
    },
    async close() {
      if (!sessionId) return;
      const id = sessionId;
      sessionId = null;
      // Best effort: the gateway closes idle sessions itself.
      await fetchImpl(url, { method: 'DELETE', headers: { 'mcp-session-id': id }, signal: AbortSignal.timeout(5_000) }).catch(() => {});
    },
  };
}
