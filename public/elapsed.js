// Waiting, made visible. Whatever the server marked with data-since (a run
// on its way) counts up once a second, and says how long it usually takes
// when that is known (data-typical, in milliseconds). A run well past its
// usual time says so, so a stuck one stands out from a slow one.

/** "42s", "3m 05s", "1h 02m": a wait as a person reads it. */
export function span(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** "3 min", "1 h 10 min": a usual duration, rounded the way it is meant. */
function roughly(ms) {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

/** Writes one counter's text. An empty label leaves only the time. */
function draw(el, now) {
  const since = Date.parse(el.dataset.since);
  if (Number.isNaN(since)) return;
  if (el.dataset.label === undefined) el.dataset.label = el.textContent.trim();
  const took = now - since;
  const typical = Number(el.dataset.typical);
  let text = el.dataset.label ? `${el.dataset.label} ${span(took)}` : span(took);
  // Well past the usual: half as long again, and at least a minute more.
  const late = typical > 0 && took > typical * 1.5 && took - typical > 60_000;
  if (typical > 0) text += late ? ', longer than usual' : `, usually ${roughly(typical)}`;
  el.textContent = text;
  el.classList.toggle('late', late);
}

/** Counts every marked wait under `root`, now and once a second. */
export function countUp(root = document) {
  const tick = () => {
    const now = Date.now();
    for (const el of root.querySelectorAll('[data-since]')) draw(el, now);
  };
  tick();
  return setInterval(tick, 1000);
}
