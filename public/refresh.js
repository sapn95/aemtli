// Keeps a page up to date while it is looked at: every half minute, and at
// once when the app comes back to the front, it asks the server for the page
// again and loads it anew if what the server shows has changed. The browser
// keeps the scroll position across the reload.
//
// It waits while the reader is busy with the page: typing, a search or a
// note with text in it, something opened (a log, a held call's arguments),
// text selected, a request still running, or anything touched in the last
// minute, so that an outcome just shown is not wiped before it is read.

//
// While something runs (a counter from elapsed.js, or a run just started
// here) it looks every few seconds instead, so a run that ends shows its
// outcome soon after, not half a minute later.

const EVERY_MS = 30_000;
const SOON_MS = 5_000;
const QUIET_MS = 60_000;
// After "Run now": how long to look often for the run to show up.
const STARTING_MS = 120_000;

// Text that changes with the clock alone, such as "in 5 min" for a chore's
// next run, and the log of a run that goes on, which the page follows by
// itself. Left out of the comparison, or the page would reload for nothing.
const CLOCK = '.next, details.log pre';

let starting = 0;

/**
 * Says that something was just started here: look often for a while, and
 * do not count the click that started it as the reader being busy.
 */
export function expectNews() {
  starting = Date.now();
}

/** A page's <main> as the browser serialises it, without the clock's text. */
function content(html) {
  const main = new DOMParser().parseFromString(html, 'text/html').querySelector('main');
  if (!main) return '';
  for (const el of main.querySelectorAll(CLOCK)) el.textContent = '';
  return main.innerHTML;
}

/**
 * Starts refreshing. `original` is the page's <main> as the server sent it,
 * read before any script changed it.
 */
export function autoRefresh(original) {
  const main = document.querySelector('main');
  if (!main) return;
  const served = content(`<main>${original}</main>`);
  let touched = 0;
  for (const event of ['pointerdown', 'keydown', 'input']) document.addEventListener(event, () => { touched = Date.now(); }, true);

  const busy = () => {
    const active = document.activeElement;
    // The click on "Run now" is not reading: the outcome it waits for is
    // what the reload brings.
    const quietSince = starting > touched - 1000 ? 0 : touched;
    return Date.now() - quietSince < QUIET_MS
      || Boolean(active?.matches('input, textarea, select, [contenteditable]'))
      || [...main.querySelectorAll('input:not([type]), input[type=text], input[type=search], textarea')].some(field => field.value.trim())
      // The log of a run that goes on is open by itself and follows the run.
      || Boolean(main.querySelector('details[open]:not([data-follow])'))
      || Boolean(String(window.getSelection?.() ?? '').trim())
      // An outcome that ends in "…" is a request still on its way.
      || [...main.querySelectorAll('.outcome, #notice, #ask-outcome')].some(p => p.textContent.trim().endsWith('…'));
  };

  let running = false;
  async function look() {
    if (running || document.visibilityState !== 'visible' || busy()) return;
    running = true;
    try {
      const res = await fetch(location.href, { cache: 'no-store', headers: { accept: 'text/html' } });
      // A redirect is Access asking to log in again: a reload shows that page.
      if (!res.ok || res.redirected) return;
      if (content(await res.text()) !== served && !busy()) location.reload();
    } catch {
      // Offline for the moment: the next look tries again.
    } finally {
      running = false;
    }
  }

  const often = () => Date.now() - starting < STARTING_MS || Boolean(main.querySelector('[data-since]'));
  const loop = async () => {
    await look();
    setTimeout(loop, often() ? SOON_MS : EVERY_MS);
  };
  setTimeout(loop, often() ? SOON_MS : EVERY_MS);
  document.addEventListener('visibilitychange', look);
}
