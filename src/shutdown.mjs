// Ending a server the way Kubernetes asks. A pod that is moved gets SIGTERM
// and a grace period (30 seconds unless the pod says otherwise), then
// SIGKILL. Told to stop, a server here stops listening, lets the calls it is
// answering finish, and exits before the grace period is over. A call that
// arrives after that is refused, which is the one failure every client here
// tries again: it never reached anything, so the next pod can take it.

/**
 * Counts the requests a server is still answering. `counts(req)` leaves out
 * what never ends by itself, such as the event stream a page keeps open.
 */
export function inFlight(server, counts = () => true) {
  const open = new Set();
  const waiting = [];
  const look = () => {
    if (open.size > 0) return;
    for (const done of waiting.splice(0)) done();
  };
  server.on('request', (req, res) => {
    if (!counts(req)) return;
    open.add(res);
    res.once('close', () => {
      open.delete(res);
      look();
    });
  });
  return {
    busy: () => open.size,
    /** Resolves when nothing that counts is being answered. */
    idle() {
      return new Promise(resolve => {
        waiting.push(resolve);
        look();
      });
    },
  };
}

/** True for a request that asks for an event stream, as a page's EventSource does. */
export const wantsStream = req => /^text\/event-stream\b/.test(req.headers.accept ?? '');

/**
 * Wires SIGTERM and SIGINT to an orderly end. `servers` are HTTP servers, or
 * `{ server, counts }` for one with streams that should not be waited for.
 * `close` puts away what is behind them (child processes, sockets) once the
 * calls that used it are done, and gets `closeMs` to do so. Told a second
 * time, the process goes at once. Returns the function the signals call.
 */
export function stopOnSignal({ servers, graceMs = 25_000, closeMs = 3000, close = () => {}, log = () => {}, proc = process, signals = ['SIGTERM', 'SIGINT'] }) {
  const watched = servers.map(s => (s.server ? s : { server: s })).map(({ server, counts }) => ({ server, flight: inFlight(server, counts) }));
  const busy = () => watched.reduce((n, w) => n + w.flight.busy(), 0);
  const after = ms => new Promise(resolve => { setTimeout(resolve, ms, true).unref(); });
  let stopping = null;

  function stop(signal) {
    if (stopping) return proc.exit(0);
    const began = Date.now();
    stopping = (async () => {
      const calls = busy();
      log(`${signal}: no new calls${calls ? `, ${calls} to finish` : ''}`, { signal, inFlight: calls });
      for (const { server } of watched) server.close();
      const late = await Promise.race([Promise.all(watched.map(w => w.flight.idle())).then(() => false), after(graceMs)]);
      const cut = busy();
      await Promise.race([
        Promise.resolve().then(close).catch(err => log('could not close everything', { level: 'warn', error: err })),
        after(closeMs),
      ]);
      // Streams, and whatever is left when the grace period is over.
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
