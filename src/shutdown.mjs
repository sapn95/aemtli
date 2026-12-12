// Ending a server the way Kubernetes asks. A pod that is moved gets SIGTERM
// and a grace period (30 seconds unless the pod says otherwise), then
// SIGKILL. Told to stop, a server here stops listening, lets the calls it is
// answering finish, and exits before the grace period is over. A call that
// arrives after that is refused, which is the one failure every client here
// tries again: it never reached anything, so the next pod can take it.

/**
 * Counts the requests a server is still answering. `counts(req)` leaves out
 * what never ends by itself, such as the event stream a page keeps open.
 *
 * A request is over when its response is closed. With `untilAnswered` it is
 * over only when its handler has also ended the response: a caller that goes
 * away closes the response at once, while what the handler started for it is
 * still running. That is for a server whose handlers end every response.
 */
export function inFlight(server, counts = () => true, { untilAnswered = false } = {}) {
  const open = new Set();
  const waiting = [];
  let stopping = false;
  const look = () => {
    if (open.size > 0) return;
    for (const done of waiting.splice(0)) done();
  };
  // An answer after which the server closes its connection: the caller's
  // next call then needs a new one, which a server that has stopped refuses.
  // Over the old one it would be taken.
  const lastOnItsConnection = res => {
    if (!res.headersSent) res.setHeader('connection', 'close');
  };
  // Before the server's own handler, which may answer at once.
  server.prependListener('request', (req, res) => {
    if (stopping) lastOnItsConnection(res);
    if (!counts(req)) return;
    open.add(res);
    let closed = false;
    let answered = !untilAnswered;
    const settle = () => {
      // A request that never arrived whole had nothing started for it.
      if (!closed || !(answered || !req.complete)) return;
      open.delete(res);
      look();
    };
    if (untilAnswered) {
      const end = res.end;
      res.end = function (...args) {
        answered = true;
        const out = end.apply(this, args);
        settle();
        return out;
      };
    }
    res.once('close', () => {
      closed = true;
      settle();
    });
  });
  return {
    busy: () => open.size,
    /** The server is stopping: from here on every answer is the last on its connection. */
    stop() {
      stopping = true;
      for (const res of open) lastOnItsConnection(res);
    },
    /** Resolves when nothing that counts is being answered. */
    idle() {
      return new Promise(resolve => {
        waiting.push(resolve);
        look();
      });
    },
  };
}

/**
 * True for a request that asks for an event stream, as a page's EventSource
 * does. Only a GET: a request that changes something is always waited for,
 * whatever it says it accepts.
 */
export const wantsStream = req => req.method === 'GET' && /^text\/event-stream\b/.test(req.headers.accept ?? '');

/**
 * Wires SIGTERM and SIGINT to an orderly end. `servers` are HTTP servers, or
 * `{ server, counts, untilAnswered }` as `inFlight` takes them, for one with
 * streams that should not be waited for or with work that outlasts its caller.
 * `close` puts away what is behind them (child processes, sockets) once the
 * calls that used it are done, and gets `closeMs` to do so. Told a second
 * time, the process goes at once. Returns the function the signals call.
 */
export function stopOnSignal({ servers, graceMs = 25_000, closeMs = 3000, close = () => {}, log = () => {}, proc = process, signals = ['SIGTERM', 'SIGINT'] }) {
  const watched = servers.map(s => (s.server ? s : { server: s })).map(({ server, counts, untilAnswered }) => ({ server, flight: inFlight(server, counts, { untilAnswered }) }));
  const busy = () => watched.reduce((n, w) => n + w.flight.busy(), 0);
  const after = ms => new Promise(resolve => { setTimeout(resolve, ms, true).unref(); });
  let stopping = null;

  function stop(signal) {
    if (stopping) return proc.exit(0);
    const began = Date.now();
    stopping = (async () => {
      const calls = busy();
      log(`${signal}: no new calls${calls ? `, ${calls} to finish` : ''}`, { signal, inFlight: calls });
      for (const { server, flight } of watched) {
        server.close();
        flight.stop();
      }
      // Done is when none of them is answering at the same moment. While one
      // finished, another may have been given a call over a connection it
      // still had, so each having been idle once is not enough.
      const drained = (async () => {
        while (busy() > 0) await Promise.all(watched.map(w => w.flight.idle()));
        return false;
      })();
      const late = await Promise.race([drained, after(graceMs)]);
      const cut = busy();
      // With nothing being answered, a connection that is left is a stream or
      // waits for a next call. They go now, so that no call comes in while
      // what is behind the servers is put away.
      if (!late) for (const { server } of watched) server.closeAllConnections();
      await Promise.race([
        Promise.resolve().then(close).catch(err => log('could not close everything', { level: 'warn', error: err })),
        after(closeMs),
      ]);
      // Whatever is left when the grace period is over.
      for (const { server } of watched) server.closeAllConnections();
      log(late ? `stopped after ${Math.round(graceMs / 1000)} s with ${cut} unfinished` : 'stopped', { signal, ms: Date.now() - began, cut, ...(late ? { level: 'warn' } : {}) });
      proc.exit(0);
    })();
    return stopping;
  }

  for (const signal of signals) proc.on(signal, () => stop(signal));
  return stop;
}

/** The grace period from STOP_GRACE_SECONDS, in milliseconds; 25 seconds unless set. */
export function graceMs(env) {
  if (env.STOP_GRACE_SECONDS === undefined || env.STOP_GRACE_SECONDS === '') return 25_000;
  const seconds = Number(env.STOP_GRACE_SECONDS);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('STOP_GRACE_SECONDS must be a number of seconds');
  return seconds * 1000;
}
