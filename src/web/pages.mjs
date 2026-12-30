// HTML for the pages. Server-rendered, no framework: every value that came
// from a recipe, a run or the cluster goes through `esc` (or, for a run's
// result, through the Markdown renderer, which allows no raw HTML), and the
// only scripts are the two files in public/, pinned by the CSP in server.mjs.
//
// The dashboard is an Ämtliplan, the weekly chore chart of a Swiss
// household: one row per chore, one column per day, a tick where it was
// done and a red stroke where it was not.

import { toolWords } from './approvals.mjs';

/** Escapes text for HTML element content and attribute values. */
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** Formats an instant in `timeZone` with the given Intl options (en-GB). */
function fmt(date, timeZone, options) {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', ...options }).format(date);
}

/** "Mon 12 Oct, 08:13", or an empty string for no date. */
export function when(iso, timeZone = 'UTC') {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return fmt(d, timeZone, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).replace(/,(?= \d{2}:)/, ',');
}

/** "08:13" for an instant. */
function hm(date, timeZone) {
  return fmt(date, timeZone, { hour: '2-digit', minute: '2-digit' });
}

/** "3m 12s" for a duration in milliseconds. */
export function duration(ms) {
  if (typeof ms !== 'number') return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** How much of the end of goose's log a run page shows, and follows. */
export const LOG_CHARS = 20_000;

/**
 * How long a chore usually takes: the median of its last ten finished runs
 * that got through, or null with fewer than two of them. A failed run often
 * stops early and would make the wait look shorter than it is.
 */
export function typicalMs(runs) {
  const took = runs
    .filter(r => ['succeeded', 'degraded'].includes(r.status) && typeof r.durationMs === 'number' && r.durationMs > 0)
    .slice(0, 10)
    .map(r => r.durationMs)
    .sort((a, b) => a - b);
  if (took.length < 2) return null;
  const mid = Math.floor(took.length / 2);
  return took.length % 2 ? took[mid] : Math.round((took[mid - 1] + took[mid]) / 2);
}

/**
 * Something that is going on now, for elapsed.js to count up: how long it has
 * run, and how long it usually takes. Without the script it says "running".
 */
function elapsed(startedAt, typical, text = 'running') {
  const usually = typeof typical === 'number' ? ` data-typical="${esc(typical)}"` : '';
  return `<span class="elapsed" data-since="${esc(startedAt)}"${usually}>${esc(text)}</span>`;
}

// A Job that is there before its run has written its record.
const STARTING = '<span class="starting">starting</span>';

const STATUS_WORDS = { succeeded: 'Done', degraded: 'Done with errors', failed: 'Failed', cancelled: 'Stopped', running: 'Running' };

/** A run's status as a word with its colour. */
function status(value) {
  if (!value) return '<span class="status none">Not run yet</span>';
  return `<span class="status ${esc(value)}">${esc(STATUS_WORDS[value] ?? value)}</span>`;
}

/** The frame every page shares. `active` marks the current section in the nav. */
export function layout({ title, user, version, body, script, active }) {
  const nav = (href, label, key) => `<a href="${href}"${active === key ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#f5f7f8" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#1f2b27" media="(prefers-color-scheme: dark)">
<title>${esc(title)} – ämtli</title>
<link rel="icon" href="/static/icon.svg?v=${esc(version)}" type="image/svg+xml">
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">
<link rel="apple-touch-icon" href="/static/icons/apple-touch-icon.png?v=${esc(version)}">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="ämtli">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="preload" href="/static/fonts/schibsted-grotesk.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/static/app.css?v=${esc(version)}">
</head>
<body>
<header class="top">
  <a class="wordmark" href="/">ämtli</a>
  <nav>${nav('/', 'Chores', 'chores')}${nav('/approvals', 'Approvals <span class="badge" id="pending-count" hidden></span>', 'approvals')}${nav('/chat', 'Chat', 'chat')}${nav('/connections', 'Connections', 'connections')}</nav>
  <span class="who">${esc(user ?? '')}</span>
</header>
<main>
${body}
</main>
<footer>ämtli ${esc(version)}, goose recipes on a schedule</footer>
${script ? `<script type="module" src="/static/${esc(script)}?v=${esc(version)}"></script>` : ''}
</body>
</html>`;
}

/**
 * The web app manifest. Behind Access like every page, which is why the
 * layout links it with its cookie. Both colours are the paper of the dark
 * theme. Chrome on Android paints the manifest's colour in a band under an
 * installed app, where the gesture bar is, and reads no dark variant of it;
 * the light paper made that band a white bar under the dark page. Once a
 * page has loaded, the layout's theme-color tags colour the status bar for
 * either scheme. The maskable icon keeps its tick inside the safe zone.
 */
export function manifest(version) {
  const icon = (name, size, purpose) => ({ src: `/static/icons/${name}?v=${encodeURIComponent(version)}`, sizes: `${size}x${size}`, type: 'image/png', purpose });
  return {
    id: '/',
    name: 'ämtli',
    short_name: 'ämtli',
    description: 'Chores goose does on a schedule, and a chat with it.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#1f2b27',
    theme_color: '#1f2b27',
    icons: [icon('icon-192.png', 192, 'any'), icon('icon-512.png', 512, 'any'), icon('icon-maskable-512.png', 512, 'maskable')],
  };
}

/**
 * What the service worker shows when a page cannot be fetched. It holds
 * nothing personal, so the worker may keep it; the stylesheet is the one it
 * keeps along with it.
 */
export function offlinePage(version) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>No connection – ämtli</title>
<link rel="stylesheet" href="/static/app.css?v=${esc(version)}">
</head>
<body>
<header class="top"><a class="wordmark" href="/">ämtli</a></header>
<main><section class="empty"><h1>No connection</h1>
<p>ämtli cannot be reached from here just now. Nothing is lost: the chores run on their schedule either way, and goose goes on with what it was asked.</p>
<p><a href="/">Try again</a></p></section></main>
</body>
</html>`;
}

/** "in 20 min", "in 3 h", "tomorrow 07:00", "Mon 07:00" for a time ahead. */
function soon(iso, now, timeZone) {
  const at = new Date(iso);
  const minutes = Math.round((at - now) / 60_000);
  if (minutes < 1) return 'any moment';
  if (minutes < 60) return `in ${minutes} min`;
  if (minutes < 10 * 60) return `in ${Math.round(minutes / 60)} h`;
  const day = fmt(at, timeZone, { weekday: 'short' });
  const today = fmt(now, timeZone, { weekday: 'short' });
  const tomorrow = fmt(new Date(now.getTime() + 86_400_000), timeZone, { weekday: 'short' });
  const prefix = day === today ? 'today' : day === tomorrow ? 'tomorrow' : day;
  return `${prefix} ${hm(at, timeZone)}`;
}

const MARKS = { succeeded: '✓', degraded: '!', failed: '✗', cancelled: '✗', running: '…' };

/**
 * One day of one chore: the run that happened, or the slot that passed
 * without one, or the slot still to come. A day with runs links to the last
 * of them; `n×` says how many when there were several.
 */
function day(cell, timeZone) {
  const label = fmt(cell.start, timeZone, { weekday: 'short', day: 'numeric', month: 'short' });
  const marks = [];
  const says = [];
  if (cell.runs.length) {
    const run = cell.runs.at(-1);
    const count = cell.runs.length > 1 ? `<span class="count">${cell.runs.length}×</span>` : '';
    marks.push(`<a class="mark ${esc(run.status)}" href="/recipes/${esc(run.recipe)}/runs/${esc(run.id)}">${MARKS[run.status] ?? '?'}${count}</a>`);
    says.push(`${cell.runs.length > 1 ? `${cell.runs.length} runs, last ` : ''}${(STATUS_WORDS[run.status] ?? run.status).toLowerCase()} at ${hm(new Date(run.startedAt), timeZone)}`);
  }
  // A day can hold both: a slot that passed with nothing in it, and a run
  // somebody started by hand. Then it shows both marks.
  if (cell.missed.length) {
    marks.push('<span class="mark missed" aria-hidden="true"></span>');
    says.push(`did not run at ${cell.missed.map(at => hm(at, timeZone)).join(', ')}`);
  }
  if (cell.planned.length) {
    marks.push('<span class="mark due" aria-hidden="true"></span>');
    says.push(`due at ${cell.planned.map(at => hm(at, timeZone)).join(', ')}`);
  }
  if (!marks.length) {
    marks.push('<span class="mark none" aria-hidden="true"></span>');
    says.push('nothing');
  }
  const classes = ['day', cell.today ? 'today' : '', cell.runs.length ? 'ran' : '', cell.missed.length ? 'late' : ''];
  const title = `${label}: ${says.join(', ')}`;
  return `<li class="${classes.filter(Boolean).join(' ')}" title="${esc(title)}">
    <span class="dow" aria-hidden="true">${esc(fmt(cell.start, timeZone, { weekday: 'narrow' }))}</span>
    <span class="marks">${marks.join('')}</span>
    <span class="visually-hidden">${esc(title)}</span>
  </li>`;
}

/** The week's days as a heading row, in the column the strips sit in. */
function weekHead(week, timeZone) {
  const cells = week.days.map(d => `<li${d.today ? ' class="today"' : ''}><span class="dow">${esc(fmt(d.start, timeZone, { weekday: 'short' }))}</span> <span class="dom">${esc(fmt(d.start, timeZone, { day: 'numeric' }))}</span></li>`).join('');
  return `<div class="week-head" aria-hidden="true"><ol class="days">${cells}</ol></div>`;
}

/**
 * One chore: what it is, when it runs, its week, and what came of the last
 * run. The same markup carries the week on a phone, where it sits under the
 * name, and on a wide screen, where the strips line up into the chart.
 */
function chore(it, now, timeZone) {
  const strip = it.week.map(cell => day(cell, timeZone)).join('');
  const schedule = it.suspended
    ? `Paused. Normally ${it.scheduleText.replace(/^(Every|On|Weekdays|Weekends)\b/, w => w.toLowerCase())}`
    : it.scheduleText;
  // A run that is on its way counts up in the browser (elapsed.js); a Job
  // whose run has not written its record yet is still starting.
  let next;
  if (it.running) next = it.lastRun?.status === 'running' ? elapsed(it.lastRun.startedAt, it.typicalMs) : STARTING;
  else next = esc(it.suspended || !it.nextRun ? 'only by hand' : soon(it.nextRun, now, timeZone));
  const last = it.lastRun
    ? `<a href="/recipes/${esc(it.name)}/runs/${esc(it.lastRun.id)}">${status(it.lastRun.status)} ${esc(when(it.lastRun.startedAt, timeZone))}</a>`
    : status(null);
  // What the search box matches: the name, the title, the words and the description.
  const words = [it.name, it.title, it.scheduleText, it.description].filter(Boolean).join(' ').toLowerCase();
  return `<li class="chore" data-search="${esc(words)}"${it.favorite ? ' data-fav="1"' : ''}>
  <div class="head">
    <button type="button" class="fav" data-recipe="${esc(it.name)}" aria-pressed="${it.favorite ? 'true' : 'false'}" aria-label="Favourite: ${esc(it.title)}" title="${it.favorite ? 'A favourite' : 'Make it a favourite'}">${it.favorite ? '★' : '☆'}</button>
    <a class="name" href="/recipes/${esc(it.name)}"${it.description ? ` title="${esc(it.description)}"` : ''}>${esc(it.title)}</a>
    <p class="when" title="${esc(schedule)} (${esc(it.schedule)}, ${esc(it.timeZone)})">${esc(schedule)}</p>
  </div>
  <ol class="strip">${strip}</ol>
  <div class="meta">
    <span class="next">${next}</span>
    <span class="last">${last}</span>
  </div>
  <div class="act"><button class="run quiet-button" data-recipe="${esc(it.name)}"${it.running ? ' disabled' : ''}>Run now</button></div>
</li>`;
}

// An app on the home screen has no reload button of its own, and a run
// started here shows its outcome only on a fresh page. app.css shows this
// one only there (display-mode: standalone).
const RELOAD = '<button type="button" class="reload quiet-button">Reload</button>';

/** The Ämtliplan: every chore with its schedule and this week. */
function plan(items, week, now, timeZone) {
  // Favourites first, then by when they run next.
  const ordered = [...items].sort((a, b) => (b.favorite - a.favorite) || (a.nextRun ?? '9999').localeCompare(b.nextRun ?? '9999'));
  const range = `${fmt(week.days[0].start, timeZone, { day: 'numeric', month: 'short' })} to ${fmt(week.days[6].start, timeZone, { day: 'numeric', month: 'short' })}`;
  return `<section class="plan" aria-labelledby="plan-title">
<div class="plan-head">
  <h1 id="plan-title">This week</h1><p class="range">${esc(range)}</p>
  <div class="find" role="search">
    <input type="search" id="find" placeholder="Search ${items.length} chores" aria-label="Search chores" autocomplete="off" spellcheck="false">
    <button type="button" id="only-fav" class="chip" aria-pressed="false"><span aria-hidden="true">★</span> Favourites</button>
    ${RELOAD}
  </div>
</div>
${weekHead(week, timeZone)}
<ul class="chores">
${ordered.map(it => chore(it, now, timeZone)).join('\n')}
</ul>
<p id="none" class="quiet" hidden>Nothing matches.</p>
<p id="notice" class="notice" role="status"></p>
</section>`;
}

const REQUEST_WORDS = { pending: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed', rejected: 'Rejected', expired: 'Expired' };
const REQUEST_CLASS = { pending: 'running', running: 'running', done: 'succeeded', failed: 'failed', rejected: 'none', expired: 'none' };

/**
 * Text as it will run, with nothing hidden: characters that render as nothing
 * or reorder what follows (zero-width, bidi controls, other controls) are
 * written out as their code point, so what the owner reads is what executes.
 */
export function visible(text) {
  return esc(String(text)).replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Variation_Selector}\u115f\u1160\u3164\uffa0]/gu,
    c => `<span class="hidden-char">U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}</span>`);
}

/**
 * One argument of a held call, whole: short values inline, the rest as a
 * block. A list or an object is laid out line by line, unless that makes it
 * several times as long: lists nested deep are mostly indentation then, and
 * a page of megabytes helps nobody decide. On one line it is still whole.
 */
function argValue(value) {
  let text = value;
  if (typeof value !== 'string') {
    const compact = JSON.stringify(value);
    text = JSON.stringify(value, null, 2);
    if (text.length > 4 * compact.length + 200) text = compact;
  }
  return text.includes('\n') || text.length > 120 ? `<pre>${visible(text)}</pre>` : visible(text);
}

/** Every argument of a held call, in full: the owner approves exactly what runs. */
function argList(args) {
  const entries = Object.entries(args ?? {});
  if (!entries.length) return '<p class="quiet">No arguments.</p>';
  return `<dl class="args">${entries.map(([k, v]) => `<div><dt>${visible(k)}</dt><dd>${argValue(v)}</dd></div>`).join('')}</dl>`;
}

/** Gateways that could not be asked. */
function unreachableNote(unreachable) {
  return unreachable.map(u => `<p class="down">Could not ask ${esc(u.title)}: ${esc(u.error)}.</p>`).join('');
}

/**
 * The box for a word to goose beside a decision: what he types goes into a
 * conversation once the call is decided, so a wrong call can be corrected in
 * the same breath. Empty when the chat is off, and the conversations are
 * filled in by the page itself (app.js), which knows what is open.
 */
const sayBox = (chat, gateway, id) => (chat ? `<div class="say">
  <label><span class="visually-hidden">Tell goose</span><input type="text" class="say-text" maxlength="500" placeholder="Tell goose what to do instead (optional)" data-gateway="${esc(gateway)}" data-id="${esc(id)}"></label>
  <label class="say-where">in <select class="say-chat" aria-label="Conversation"><option value="">the newest conversation</option></select></label>
</div>` : '');

/** Calls the gateways hold for the owner, each with Approve and Reject. */
export function needsYou({ items, unreachable }, timeZone, chat = false) {
  if (!items.length && !unreachable.length) return '';
  const cards = items.map(r => `<li class="request">
  <p class="ask"><span class="gw">${esc(r.gatewayTitle)}</span> wants to <strong>${esc(toolWords(r.tool, r.gateway))}</strong> <code class="tool">${visible(r.tool)}</code></p>
  ${argList(r.arguments)}
  <p class="asked">Asked ${esc(when(r.requestedAt, timeZone))}</p>
  ${sayBox(chat, r.gateway, r.id)}
  <div class="decide"><button class="approve" data-gateway="${esc(r.gateway)}" data-id="${esc(r.id)}">Approve</button><button class="reject quiet-button" data-gateway="${esc(r.gateway)}" data-id="${esc(r.id)}">Reject</button></div>
  <p class="outcome" role="status"></p>
</li>`).join('\n');
  return `<section class="needs" id="needs" aria-labelledby="needs-title">
${items.length ? `<h2 id="needs-title">Needs you</h2><ul class="requests">\n${cards}\n</ul>` : '<h2 id="needs-title" class="visually-hidden">Gateways</h2>'}
${unreachableNote(unreachable)}
</section>`;
}

/**
 * What goose reaches, one gateway each, and the logins they keep; then
 * whether this device gets notifications. The page asks each gateway
 * itself (connections.js), so a slow one holds up nothing, and push.js
 * asks the browser.
 */
export function connectionsPage(gateways, webPush = false) {
  const rows = gateways.map(g => `<li class="connection" data-gateway="${esc(g.name)}">
  <h2>${esc(g.title)}</h2>
  <p class="account quiet" role="status">Asking…</p>
  <button type="button" class="login" hidden>Log in again</button>
  <div class="device" hidden></div>
</li>`).join('\n');
  const list = gateways.length
    ? `<p class="quiet">What goose reaches, one gateway each. A gateway that keeps a login of its own, such as Outlook, renews it here.</p>
<ul class="connection-list">
${rows}
</ul>`
    : '<p>No gateways yet. A gateway serves one MCP server to the agents and holds the calls that need your approval. Set <code>GATEWAYS</code> to list them, as the README describes.</p>';
  const push = webPush
    ? `<p class="push-state quiet" role="status">Asking this browser…</p>
<div class="push-buttons"><button type="button" id="push-on" hidden>Turn on</button><button type="button" id="push-test" class="quiet-button" hidden>Send a test</button><button type="button" id="push-off" class="quiet-button" hidden>Turn off</button></div>`
    : '<p class="quiet">Web Push is not set up on the server (<code>VAPID_PRIVATE_KEY_FILE</code>).</p>';
  return `<section class="connections">
<h1>Connections</h1>
${list}
</section>
<section class="push" aria-labelledby="push-title"${webPush ? ' data-push="on"' : ''}>
<h2 id="push-title">Notifications on this device</h2>
<p class="quiet">A held call, a question from goose in the chat, and what a job reports.</p>
${push}
</section>`;
}

/** Every held call the gateways remember, decided or not. */
export function approvalsPage({ items, unreachable }, configured, timeZone, chat = false) {
  if (!configured) {
    return `<section class="empty"><h1>No gateways yet</h1>
<p>A gateway serves one MCP server to the agents and holds the calls that need your approval. Set <code>GATEWAYS</code> to list them, as the README describes.</p></section>`;
  }
  const rows = items.slice(0, 100).map(r => `<li class="${r.status === 'pending' ? 'request' : 'decided'}">
  <p class="ask"><span class="gw">${esc(r.gatewayTitle)}</span> <strong>${esc(toolWords(r.tool, r.gateway))}</strong> <code class="tool">${visible(r.tool)}</code> <span class="status ${esc(REQUEST_CLASS[r.status] ?? 'none')}">${esc(REQUEST_WORDS[r.status] ?? r.status)}</span></p>
  <p class="asked">Asked ${esc(when(r.requestedAt, timeZone))}${r.decidedAt ? `, decided ${esc(when(r.decidedAt, timeZone))}` : ''}</p>
  <details><summary>What it asked for${r.result ? ' and what came back' : ''}</summary>${argList(r.arguments)}${r.result ? `<pre class="call-result">${esc(r.result)}</pre>` : ''}</details>
  ${r.status === 'pending' ? `${sayBox(chat, r.gateway, r.id)}<div class="decide"><button class="approve" data-gateway="${esc(r.gateway)}" data-id="${esc(r.id)}">Approve</button><button class="reject quiet-button" data-gateway="${esc(r.gateway)}" data-id="${esc(r.id)}">Reject</button></div><p class="outcome" role="status"></p>` : ''}
</li>`).join('\n');
  return `<section class="approvals">
<h1>Approvals</h1>
<p class="lede">What the agents asked to do that waits for you, or waited: sending, deleting, anything with money.</p>
${unreachableNote(unreachable)}
${items.length ? `<ul class="history">\n${rows}\n</ul>` : '<p class="quiet">Nothing asked yet.</p>'}
</section>`;
}

/** The dashboard. */
export function dashboard({ items, week, timeZone, now = new Date(), needs = { items: [], unreachable: [] }, chat = false }) {
  if (!items.length) {
    return `${needsYou(needs, timeZone, chat)}<section class="empty"><h1>No chores yet</h1>
<p>A chore is a goose recipe or a job, plus a CronJob that runs it. Give the CronJob the label <code>app.kubernetes.io/part-of: aemtli</code> and it shows up here.</p>${RELOAD}</section>`;
  }
  return `${needsYou(needs, timeZone, chat)}
${plan(items, week, now, timeZone)}`;
}

/** What started a run, in words. */
const startedBy = trigger => ({ manual: 'By hand', 'catch-up': 'Caught up' })[trigger] ?? 'On schedule';

/** One chore: what it does, when, and its runs. */
export function recipePage(item, runs, timeZone) {
  const took = r => (r.status === 'running' ? elapsed(r.startedAt, item.typicalMs, '') : esc(duration(r.durationMs)));
  const rows = runs.map(r => `<li><a href="/recipes/${esc(item.name)}/runs/${esc(r.id)}"><span class="at">${esc(when(r.startedAt, timeZone))}</span>${status(r.status)}<span class="trigger">${esc(startedBy(r.trigger))}</span><span class="took">${took(r)}</span></a></li>`).join('\n');
  const now = runs[0]?.status === 'running' ? elapsed(runs[0].startedAt, item.typicalMs) : item.running ? STARTING : '';
  return `<article class="recipe">
<h1>${esc(item.title)}</h1>
<p class="lede">${esc(item.description)}</p>
<dl class="facts">
  <div><dt>When</dt><dd title="${esc(item.schedule)}">${esc(item.suspended ? 'Paused, runs only by hand' : item.scheduleText)}</dd></div>
  ${now ? `<div><dt>Now</dt><dd class="now">${now}</dd></div>` : ''}
  <div><dt>Next</dt><dd>${esc(item.suspended || !item.nextRun ? 'Not scheduled' : when(item.nextRun, timeZone))}</dd></div>
  ${item.typicalMs ? `<div><dt>Usually takes</dt><dd>${esc(duration(item.typicalMs))}</dd></div>` : ''}
</dl>
<p class="run-row"><button class="run" data-recipe="${esc(item.name)}"${item.running ? ' disabled' : ''}>Run now</button>${RELOAD}</p>
<p id="notice" class="notice" role="status"></p>
<h2>Runs</h2>
${runs.length ? `<ul class="runs">${rows}</ul>` : '<p class="quiet">It has not run yet. Run it now to see what it does.</p>'}
</article>`;
}

/** "12 KB", "1.4 MB": a file's size as a person reads it. */
const size = bytes => (bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/**
 * The box under a run that starts a conversation about it: what the owner
 * wants instead or on top, and which conversation it goes to. app.js fills
 * the list of conversations and sends it; the server puts the run in front of
 * the question.
 */
const askBox = (run, chat) => (chat ? `<section class="ask-run">
<h2>Ask goose</h2>
<form id="ask" data-recipe="${esc(run.recipe)}" data-run="${esc(run.id)}">
  <label class="visually-hidden" for="ask-text">What goose should do about this run</label>
  <textarea id="ask-text" rows="3" maxlength="2000" placeholder="Want more, or something else? Ask about this run. goose gets what it wrote with your question." required></textarea>
  <div class="ask-actions">
    <label class="say-where">in <select id="ask-chat" class="say-chat" aria-label="Conversation"><option value="">a new conversation</option></select></label>
    <button type="submit" id="ask-send">Ask goose</button>
  </div>
</form>
<p id="ask-outcome" class="notice" role="status"></p>
</section>` : '');

/**
 * One run: its answer (rendered Markdown), its numbers, and its log. A run
 * that is still going counts up how long it has taken so far, and its log is
 * open and follows what the run writes (app.js asks for it every few seconds).
 */
export function runPage(run, title, resultHtml, log, timeZone, chat = false, typical = null) {
  const going = run.status === 'running';
  const logUrl = `/recipes/${esc(run.recipe)}/runs/${esc(run.id)}/log`;
  return `<article class="run-page">
<p class="crumb"><a href="/recipes/${esc(run.recipe)}">${esc(title)}</a></p>
<h1>${esc(when(run.startedAt, timeZone))}</h1>
<dl class="facts">
  <div><dt>Result</dt><dd>${status(run.status)}</dd></div>
  <div><dt>Started</dt><dd>${esc(startedBy(run.trigger))}</dd></div>
  <div><dt>${going ? 'So far' : 'Took'}</dt><dd>${going ? elapsed(run.startedAt, typical, '') : esc(duration(run.durationMs))}</dd></div>
  <div><dt>Model</dt><dd>${esc(run.model ?? '')}</dd></div>
  <div><dt>Tokens</dt><dd>${esc((run.tokens?.total ?? 0).toLocaleString('en-GB'))}</dd></div>
</dl>
${run.error ? `<div class="error" role="alert"><h2>What went wrong</h2><p>${esc(run.error)}</p></div>` : ''}
${run.problems?.length ? `<div class="error" role="alert"><h2>What it could not do</h2><ul>${run.problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul></div>` : ''}
<section class="result md">${resultHtml || `<p class="quiet">${going ? 'The answer comes when the run is done. The log below shows what it does meanwhile.' : 'The run left no answer.'}</p>`}</section>
${run.files?.length ? `<section class="files"><h2>Files</h2><ul>${run.files.map(f => `<li><a href="/recipes/${esc(run.recipe)}/runs/${esc(run.id)}/files/${encodeURIComponent(f.name)}" download>${esc(f.name)}</a> <span class="quiet">${esc(size(f.bytes))}</span></li>`).join('')}</ul></section>` : ''}
${askBox(run, chat)}
<details class="log"${going ? ` open data-follow="${logUrl}"` : ''}><summary>goose's log</summary><pre>${esc(log.slice(-LOG_CHARS)) || (going ? 'Nothing yet.' : 'Empty.')}</pre></details>
</article>`;
}

/**
 * The chat page; public/chat.js does the talking, through the web server,
 * which holds the conversation with goose. On the left the conversations
 * goose keeps, on the right the one that is open.
 */
export function chatPage(on = true) {
  if (!on) {
    return `<section class="empty"><h1>The chat is off</h1>
<p>It needs <code>goose serve</code> and its secret in <code>GOOSE_SERVER__SECRET_KEY</code>.</p></section>`;
  }
  return `<section class="chat-page">
<aside class="chat-side" aria-label="Conversations">
  <div class="side-top">
    <button type="button" id="new" class="quiet-button">New conversation</button>
    <button type="button" id="toggle-list" class="quiet-button" aria-expanded="true" aria-controls="chat-list-box">Conversations</button>
  </div>
  <div id="chat-list-box" class="chat-list-box">
    <ul id="chats" class="chats-list"></ul>
    <label class="show-archived"><input type="checkbox" id="show-archived"> Show archived</label>
  </div>
</aside>
<div class="chat-main">
  <div class="chat-bar">
    <h1 id="chat-title">Chat with goose</h1>
    <label>Ask before tools
      <select id="mode" disabled>
        <option value="smart_approve" selected>when they change things</option>
        <option value="approve">always</option>
        <option value="auto">never</option>
        <option value="chat">no tools at all</option>
      </select>
    </label>
    <button type="button" id="archive" class="quiet-button" disabled>Archive</button>
    <button type="button" id="delete" class="quiet-button danger" disabled>Delete</button>
  </div>
  <p id="state" class="state" role="status">Pick a conversation or start one.</p>
  <p id="working" class="working" aria-hidden="true" hidden></p>
  <div id="log" class="chat" aria-live="polite"></div>
  <div id="attached" class="attached" aria-label="Images to send" hidden></div>
  <form id="form" class="composer">
    <label class="visually-hidden" for="input">Message</label>
    <textarea id="input" rows="3" placeholder="Ask goose something, or paste or drop an image here."></textarea>
    <input type="file" id="pick" accept="image/*" multiple hidden>
    <div class="composer-actions"><button type="button" id="attach" class="quiet-button">Image</button><button type="button" id="cancel" class="quiet-button" disabled>Stop</button><button type="submit" id="send">Send</button></div>
  </form>
</div>
</section>`;
}
