// The web UI: a dashboard of the recipe CronJobs, their runs, a button to run
// one now, and a chat with goose. Every route but /healthz requires a valid
// Cloudflare Access token (unless AUTH_MODE=none, for a laptop).
import { createServer } from 'node:http';
import { readFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { nextRun, describeCron, runsBetween, weekOf } from './cron.mjs';
import { renderMarkdown } from './markdown.mjs';
import { jobMeta } from '../run/meta.mjs';
import { APPROVAL_ID } from '../gateway/approvals.mjs';
import { LABEL_RECIPE, CATCH_UP, jobRunning } from './k8s.mjs';
import { listRuns, readRun, readRunFile, readRunAttachment, writeJsonAtomic, RECIPE_NAME, RUN_ID } from '../store/runs.mjs';
import { layout, dashboard, recipePage, runPage, chatPage, approvalsPage, connectionsPage, offlinePage, manifest, typicalMs, LOG_CHARS } from './pages.mjs';
import { iconPng } from './icon.mjs';
import { readAccount, readLogin } from './approvals.mjs';
import { runPrompt, QUESTION_CHARS } from './ask.mjs';
import { readImages, MAX_IMAGES_BASE64 } from './chats.mjs';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public');
const STATIC = {
  'icon.svg': 'image/svg+xml',
  'app.css': 'text/css',
  'app.js': 'text/javascript',
  'chat.js': 'text/javascript',
  'connections.js': 'text/javascript',
  'copy.js': 'text/javascript',
  'elapsed.js': 'text/javascript',
  'badge.js': 'text/javascript',
  'push.js': 'text/javascript',
  'install.js': 'text/javascript',
  'refresh.js': 'text/javascript',
  'fonts/schibsted-grotesk.woff2': 'font/woff2',
  'fonts/OFL.txt': 'text/plain',
};
// How long after its slot a scheduled run may start and still count for it:
// the pod has to be scheduled and the image maybe pulled first.
const GRACE_MS = 30 * 60_000;
// More slots than this in a day, and the week chart stops drawing them.
const SLOT_CAP = 100;

/** Sends a complete response with the headers every page carries. */
function send(res, status, type, body, extra = {}) {
  res.writeHead(status, {
    'content-type': type.startsWith('font/') || type === 'image/png' ? type : `${type}; charset=utf-8`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    // manifest-src and worker-src are named although default-src covers
    // them: the app's manifest and service worker are meant, nothing else.
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    ...extra,
  });
  res.end(body);
}

/** Reads title and description from a recipe file, if it is there. */
function recipeMeta(recipesDir, name) {
  try {
    const doc = parseYaml(readFileSync(join(recipesDir, `${name}.yaml`), 'utf8'));
    return { title: doc?.title ?? name, description: doc?.description ?? '' };
  } catch {
    // A job: its title and description sit in its first comment lines.
    try {
      const meta = jobMeta(readFileSync(join(recipesDir, `${name}.mjs`), 'utf8'));
      return { title: meta.title ?? name, description: meta.description ?? '' };
    } catch {
      return { title: name, description: '' };
    }
  }
}

/**
 * Builds the request handlers. `deps`: k8s client, dataDir, recipesDir,
 * verify (Access verifier, or null for AUTH_MODE=none), chats (the chat
 * broker, or null when there is no goose serve), allowedOrigin, version,
 * timeZone (for showing times), gateways, stateDir, log, now.
 */
export function createApp(deps) {
  const { k8s, dataDir, recipesDir, verify, allowedOrigin, version, timeZone: displayZone = 'UTC', gateways = null, stateDir = null, chats = null, webPush = null, log = console.log, now = () => new Date() } = deps;

  // The owner's favourite chores, on the web pod's own volume so a phone and a
  // laptop see the same stars. Without a state directory there are none.
  const favouritesFile = stateDir ? join(stateDir, 'favorites.json') : null;
  function favourites() {
    if (!favouritesFile) return new Set();
    try {
      const names = JSON.parse(readFileSync(favouritesFile, 'utf8'));
      return new Set(Array.isArray(names) ? names.filter(n => typeof n === 'string' && RECIPE_NAME.test(n)) : []);
    } catch {
      return new Set();
    }
  }
  // Conversations the owner put away: kept here rather than in goose, which
  // has no such thing over ACP. Hidden from the list until the page asks for
  // them, and never deleted by it.
  const archivedFile = stateDir ? join(stateDir, 'chats-archived.json') : null;
  function archived() {
    if (!archivedFile) return new Set();
    try {
      const ids = JSON.parse(readFileSync(archivedFile, 'utf8'));
      return new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && CHAT_ID.test(id)) : []);
    } catch {
      return new Set();
    }
  }
  function saveArchived(ids) {
    mkdirSync(stateDir, { recursive: true });
    writeJsonAtomic(archivedFile, [...ids].sort().slice(0, 500));
  }

  const NONE = { items: [], unreachable: [] };

  /** Resolves with the user's email, or null when the request may not pass. */
  async function identify(req) {
    if (!verify) return 'local';
    try {
      const { email } = await verify(req.headers['cf-access-jwt-assertion']);
      return email;
    } catch (err) {
      // The path only: a query string can carry what must not be in a log.
      log(`refused ${req.method} ${req.url.split('?')[0]}: ${err.message}`, { level: 'warn', method: req.method, path: req.url.split('?')[0] });
      return null;
    }
  }

  /** One dashboard row per recipe CronJob, joined with its runs and Jobs. */
  async function collect() {
    const [crons, jobs] = await Promise.all([k8s.listCronJobs(), k8s.listJobs()]);
    const starred = favourites();
    return crons.map(cron => {
      const name = cron.metadata.labels?.[LABEL_RECIPE] ?? cron.metadata.name;
      const timeZone = cron.spec.timeZone ?? 'UTC';
      let next = null;
      try { next = nextRun(cron.spec.schedule, now(), timeZone)?.toISOString() ?? null; } catch { /* shown blank */ }
      const running = jobs.some(j => j.metadata.labels?.[LABEL_RECIPE] === name && jobRunning(j));
      const runs = listRuns(dataDir, name, 50);
      const suspended = Boolean(cron.spec.suspend);
      return {
        name,
        cronJob: cron.metadata.name,
        ...recipeMeta(recipesDir, name),
        schedule: cron.spec.schedule,
        // The words are wall-clock time in the CronJob's zone; say which
        // when the page shows times in another one.
        scheduleText: describeCron(cron.spec.schedule) + (timeZone === displayZone ? '' : ` (${timeZone})`),
        timeZone,
        suspended,
        nextRun: suspended ? null : next,
        running,
        lastRun: runs[0] ?? null,
        typicalMs: typicalMs(runs),
        favorite: starred.has(name),
        week: weekCells(cron, runs, timeZone),
      };
    }).sort((a, b) => a.title.localeCompare(b.title));
  }

  /**
   * This week's cells for one CronJob: the runs that happened, the slots
   * still due, and the slots that passed without a run. A scheduled run
   * keeps a slot if it started from a minute before it until GRACE_MS after
   * it, or until the next slot if that comes sooner, so one run never keeps
   * two slots. A run that makes up for a missed one keeps the last slot
   * before it, however late it is (catch-up.mjs). Only slots after the CronJob was created and after the oldest
   * run still on disk are judged, so a new chore or pruned runs never read
   * as missed. That is the oldest run of any trigger: pruning keeps the
   * newest runs, whatever started them. A day with SLOT_CAP slots or more
   * shows its runs only; a hundred empty boxes would say nothing.
   */
  function weekCells(cron, runs, timeZone) {
    const at = now().getTime();
    const schedule = cron.spec.schedule;
    const started = runs.filter(r => r.trigger !== 'manual').map(r => Date.parse(r.startedAt));
    const late = runs.filter(r => r.trigger === CATCH_UP).map(r => Date.parse(r.startedAt));
    const created = Date.parse(cron.metadata.creationTimestamp ?? '') || 0;
    const oldest = runs.length ? Date.parse(runs.at(-1).startedAt) || 0 : 0;
    const judgeFrom = Math.max(created, oldest);
    return weekOf(now(), displayZone).map(day => {
      const cell = {
        start: day.start,
        today: day.today,
        runs: runs.filter(r => new Date(r.startedAt) >= day.start && new Date(r.startedAt) < day.end).reverse(),
        planned: [],
        missed: [],
      };
      const slots = cron.spec.suspend ? [] : safeRuns(schedule, day.start, day.end, timeZone);
      if (slots.length >= SLOT_CAP) return cell;
      slots.forEach((slot, i) => {
        const t = slot.getTime();
        const following = slots[i + 1] ?? safeNext(schedule, slot, timeZone);
        const until = Math.min(t + GRACE_MS, following ? following.getTime() : Infinity);
        if (started.some(s => s >= t - 60_000 && s < until)) return;
        if (late.some(s => s >= t && s < (following?.getTime() ?? Infinity))) return;
        if (at < until) cell.planned.push(slot);
        else if (t >= judgeFrom) cell.missed.push(slot);
      });
      return cell;
    });
  }

  /** The next scheduled time after `from`, or null. */
  function safeNext(schedule, from, zone) {
    try { return nextRun(schedule, from, zone); } catch { return null; }
  }

  /** Scheduled times in a window, or none if the expression does not parse. */
  function safeRuns(schedule, from, to, zone) {
    if (from >= to) return [];
    try { return runsBetween(schedule, from, to, zone, SLOT_CAP); } catch { return []; }
  }

  /** A page inside the shared layout. */
  const page = (res, user, title, body, script = 'app.js', active = 'chores') =>
    send(res, 200, 'text/html', layout({ title, user, version, body, script, active }));

  /**
   * POST /api/recipes/<name>/run. A same-origin check stands in for a CSRF
   * token: the browser sets Sec-Fetch-Site and Origin itself, and another
   * site's form cannot fake either.
   */
  function sameOrigin(req) {
    const site = req.headers['sec-fetch-site'];
    // Neither header to go by (no PUBLIC_ORIGIN, and a client that does not
    // say where it posts from): refused, since nothing shows it is this page.
    if (!site && !allowedOrigin) return false;
    return !((site && site !== 'same-origin') || (allowedOrigin && req.headers.origin !== allowedOrigin));
  }
  const crossSite = res => send(res, 403, 'application/json', JSON.stringify({ error: 'cross-site request refused' }));

  const CHAT_ID = /^[A-Za-z0-9_.-]{1,64}$/;
  const IMAGE_ID = /^[0-9a-f]{24}$/;
  // A message with its images: their base64, and room for the text.
  const SAY_BYTES = MAX_IMAGES_BASE64 + 256 * 1024;
  const sendJson = (res, status, body) => send(res, status, 'application/json', JSON.stringify(body));

  /** A JSON body of at most `limit` bytes (64 KB), or null. */
  function jsonBody(req, limit = 65536) {
    return new Promise(resolve => {
      let size = 0;
      const chunks = [];
      req.on('data', c => { size += c.length; if (size <= limit) chunks.push(c); });
      req.on('end', () => {
        if (size > limit) return resolve(null);
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch {
          resolve(null);
        }
      });
      req.on('error', () => resolve(null));
    });
  }

  /**
   * The chat: the conversations goose keeps, and for one of them a stream of
   * what it shows plus the few things one can do to it. Everything that
   * changes something is same-origin only.
   */
  async function chatApi(req, res, path) {
    if (!chats) return sendJson(res, 404, { error: 'the chat is off: goose serve is not configured' });
    if (req.method !== 'GET' && !sameOrigin(req)) return crossSite(res);
    const [, , , id, action, part] = path.split('/');
    try {
      if (!id) {
        if (req.method === 'GET') {
          const away = archived();
          return sendJson(res, 200, { chats: (await chats.list()).map(c => ({ ...c, archived: away.has(c.id) })) });
        }
        if (req.method === 'POST') {
          const body = await jsonBody(req);
          return sendJson(res, 201, await chats.create(typeof body?.mode === 'string' ? body.mode : undefined));
        }
        return sendJson(res, 405, { error: 'GET or POST' });
      }
      if (!CHAT_ID.test(id)) return sendJson(res, 404, { error: 'no such conversation' });
      if (req.method === 'DELETE' && !action) {
        await chats.remove(id);
        // A conversation that is gone is not one that was put away.
        const away = archived();
        if (away.delete(id) && archivedFile) saveArchived(away);
        return sendJson(res, 200, { deleted: id });
      }
      if (req.method === 'GET' && action === 'events') {
        let left = false;
        let stop = () => {};
        let beat = null;
        req.on('close', () => { left = true; clearInterval(beat); stop(); });
        // Loaded before the stream starts, so a conversation that is gone is
        // a plain 404, which the browser does not retry, where an ended
        // stream would be retried for ever.
        await chats.open(id);
        if (left) return undefined;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          // No buffering on the way out, so each change arrives as it happens.
          'x-accel-buffering': 'no',
        });
        stop = await chats.watch(id, res);
        if (left) stop();
        // A comment every 20 seconds keeps proxies from closing a quiet stream.
        else beat = setInterval(() => res.write(': still here\n\n'), 20_000);
        return undefined;
      }
      if (req.method === 'GET' && action === 'images') {
        const image = IMAGE_ID.test(part ?? '') ? chats.image(id, part) : null;
        // Gone from memory: the page opens the conversation again, and
        // goose's replay brings the image back.
        if (!image) return sendJson(res, 404, { error: 'no such image' });
        res.writeHead(200, {
          'content-type': image.mimeType,
          'content-length': image.data.length,
          // An id names one image for as long as it is kept.
          'cache-control': 'private, max-age=3600',
          'x-content-type-options': 'nosniff',
          // Opened on its own, an image is a document: it may show itself.
          'content-security-policy': "default-src 'none'; img-src 'self'",
        });
        return res.end(image.data);
      }
      if (req.method === 'POST') {
        const say = action === 'say';
        const body = await jsonBody(req, say ? SAY_BYTES : undefined);
        if (body === null) return sendJson(res, 400, { error: say ? 'a JSON body of at most 12 MB' : 'a JSON body of at most 64 KB' });
        if (say) {
          if (typeof body.text !== 'string') return sendJson(res, 400, { error: 'text must be a string' });
          // The larger body is for the images: the text keeps its old limit.
          if (body.text.length > 65536) return sendJson(res, 400, { error: 'the text is longer than 64 KB' });
          let images;
          try {
            images = readImages(body.images);
          } catch (err) {
            return sendJson(res, 400, { error: err.message });
          }
          if (!body.text.trim() && !images.length) return sendJson(res, 400, { error: 'text is empty' });
          await chats.say(id, body.text.trim() ? body.text : '', images);
          return sendJson(res, 202, { ok: true });
        }
        if (action === 'archive') {
          if (!archivedFile) return sendJson(res, 503, { error: 'no place to keep that (STATE_DIR)' });
          if (typeof body.archived !== 'boolean') return sendJson(res, 400, { error: 'archived must be true or false' });
          // Only a conversation goose keeps: an id that names none would take
          // a place in a file that holds 500 of them.
          if (body.archived) await chats.open(id);
          const away = archived();
          if (body.archived) away.add(id);
          else away.delete(id);
          saveArchived(away);
          return sendJson(res, 200, { archived: body.archived });
        }
        if (action === 'stop') { await chats.stop(id); return sendJson(res, 200, { ok: true }); }
        if (action === 'answer') { chats.answer(id, String(body.option ?? '')); return sendJson(res, 200, { ok: true }); }
        if (action === 'mode') {
          if (!['auto', 'approve', 'smart_approve', 'chat'].includes(body.mode)) return sendJson(res, 400, { error: 'unknown mode' });
          await chats.mode(id, body.mode);
          return sendJson(res, 200, { ok: true });
        }
      }
      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      if (res.headersSent) return res.end();
      log(`chat ${id ?? ''}: ${err.message}`, { level: 'warn', chat: id ?? null, error: err });
      return sendJson(res, err.status ?? 502, { error: err.status ? err.message : 'goose did not answer' });
    }
  }

  async function runNow(req, res, name) {
    if (!sameOrigin(req)) return crossSite(res);
    const item = (await collect()).find(i => i.name === name);
    if (!item) return send(res, 404, 'application/json', JSON.stringify({ error: 'no such recipe' }));
    if (item.running) return send(res, 409, 'application/json', JSON.stringify({ error: 'already running' }));
    const job = await k8s.runNow(item.cronJob);
    log(`manual run of ${name} as job ${job.metadata?.name}`, { recipe: name, job: job.metadata?.name });
    return send(res, 202, 'application/json', JSON.stringify({ job: job.metadata?.name }));
  }

  /**
   * A gateway's own login: GET .../account tells it, POST .../login starts
   * a new one. A gateway without one answers 404, which is no fault.
   */
  async function gatewayAccount(req, res, user, name, what) {
    const method = what === 'account' ? 'GET' : 'POST';
    if (req.method !== method) return sendJson(res, 405, { error: `${method} only` });
    if (method === 'POST' && !sameOrigin(req)) return crossSite(res);
    // Each look starts a server process at the gateway, which no other site's
    // page should be able to set off. A same-origin GET carries no Origin,
    // so here the browser's Sec-Fetch-Site is what tells.
    const site = req.headers['sec-fetch-site'];
    if (method === 'GET' && site && site !== 'same-origin') return crossSite(res);
    if (!gateways?.configured || !gateways.list.some(g => g.name === name)) return sendJson(res, 404, { error: 'no such gateway' });
    if (method === 'POST') log(`${user} starts a new ${name} login`, { gateway: name });
    let answer;
    try {
      answer = method === 'GET' ? await gateways.account(name) : await gateways.login(name);
    } catch (err) {
      log(`gateway ${name}: ${err.message}`, { level: 'warn', gateway: name, error: err });
      return sendJson(res, 502, { error: err.name === 'TimeoutError' ? 'the gateway did not answer in time' : 'the gateway did not answer' });
    }
    if (answer.status === 404) return sendJson(res, 200, { login: false });
    if (answer.status !== 200) return sendJson(res, 502, { error: `the gateway answered ${answer.status}` });
    if (method === 'POST') return sendJson(res, 200, { login: true, ...readLogin(answer.body) });
    return sendJson(res, 200, { login: true, canLogin: answer.body.canLogin === true, ...readAccount(answer.body) });
  }

  /**
   * Web Push for this browser: GET /api/push says whether the server can
   * send and with which key; POST .../subscribe keeps a subscription,
   * .../unsubscribe forgets one, and .../test sends to every device.
   */
  async function pushApi(req, res, user, path) {
    if (path === '/api/push') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' });
      return sendJson(res, 200, webPush ? { enabled: true, publicKey: webPush.publicKey, devices: webPush.count() } : { enabled: false });
    }
    const verb = path.slice('/api/push/'.length);
    if (!['subscribe', 'unsubscribe', 'test'].includes(verb)) return sendJson(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    if (!sameOrigin(req)) return crossSite(res);
    if (!webPush) return sendJson(res, 503, { error: 'Web Push is not set up (VAPID_PRIVATE_KEY_FILE)' });
    if (verb === 'test') {
      const delivered = await webPush.send({ title: 'ämtli', message: 'Notifications reach this device.', click: '/connections' });
      return sendJson(res, 200, { delivered });
    }
    const body = await jsonBody(req, 8192);
    if (!body) return sendJson(res, 400, { error: 'a JSON body' });
    if (verb === 'unsubscribe') return sendJson(res, 200, { removed: webPush.unsubscribe(String(body.endpoint ?? '')) });
    try {
      const devices = webPush.subscribe(body);
      log(`${user} turned on notifications for a device (${devices} in all)`);
      return sendJson(res, 200, { devices });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  /** Routes one authenticated request. */
  async function route(req, res, user) {
    const url = new URL(req.url, 'http://ui');
    const path = url.pathname;
    if (req.method === 'GET' && path.startsWith('/static/')) {
      const file = path.slice('/static/'.length);
      // The pages ask for ?v=<version>, so a new release is a new URL and the
      // old file can be cached for good; anything else for five minutes. A
      // script a page script imports (copy.js) comes without the version, and
      // is asked for again each time: an old one beside a new page script
      // could miss what that script imports from it.
      const pinned = url.searchParams.get('v') === version;
      const unpinned = STATIC[file] === 'text/javascript' ? 'no-cache' : 'max-age=300';
      const cache = { 'cache-control': pinned ? 'public, max-age=31536000, immutable' : unpinned };
      // The app icons are drawn in code (icon.mjs), under a fixed list of names.
      if (file.startsWith('icons/')) {
        const png = iconPng(file.slice('icons/'.length));
        return png ? send(res, 200, 'image/png', png, cache) : send(res, 404, 'text/plain', 'not found');
      }
      if (file === 'offline.html') return send(res, 200, 'text/html', offlinePage(version), cache);
      if (!Object.hasOwn(STATIC, file)) return send(res, 404, 'text/plain', 'not found');
      return send(res, 200, STATIC[file], readFileSync(join(PUBLIC, file)), cache);
    }
    // What makes ämtli an app on a phone's home screen. Both sit behind
    // Access like everything else; the page asks for the manifest with its
    // cookie (crossorigin="use-credentials" in the layout).
    if (req.method === 'GET' && path === '/manifest.webmanifest') {
      return send(res, 200, 'application/manifest+json', JSON.stringify(manifest(version)));
    }
    // At the root, not under /static/: a worker's scope is the path it was
    // served from. no-cache, so a release reaches the browser at once.
    if (req.method === 'GET' && path === '/sw.js') {
      return send(res, 200, 'text/javascript', `const VERSION = ${JSON.stringify(version)};\n${readFileSync(join(PUBLIC, 'sw.js'), 'utf8')}`, { 'cache-control': 'no-cache' });
    }
    if (req.method === 'GET' && path === '/') {
      const items = await collect();
      const week = { days: weekOf(now(), displayZone) };
      const needs = gateways?.configured ? await gateways.pending() : NONE;
      return page(res, user, 'Chores', dashboard({ items, week, timeZone: displayZone, now: now(), needs, chat: Boolean(chats) }));
    }
    if (req.method === 'GET' && path === '/chat') return page(res, user, 'Chat', chatPage(Boolean(chats)), chats ? 'chat.js' : 'app.js', 'chat');
    if (req.method === 'GET' && path === '/approvals') {
      const all = gateways?.configured ? await gateways.all() : NONE;
      return page(res, user, 'Approvals', approvalsPage(all, Boolean(gateways?.configured), displayZone, Boolean(chats)), 'app.js', 'approvals');
    }
    if (req.method === 'GET' && path === '/connections') {
      return page(res, user, 'Connections', connectionsPage(gateways?.configured ? gateways.list : [], Boolean(webPush)), 'connections.js', 'connections');
    }
    if (path === '/api/push' || path.startsWith('/api/push/')) return pushApi(req, res, user, path);
    const account = path.match(/^\/api\/gateways\/([a-z0-9-]+)\/(account|login)$/);
    if (account) return gatewayAccount(req, res, user, account[1], account[2]);
    if (path === '/api/chats' || path.startsWith('/api/chats/')) return chatApi(req, res, path);
    const star = path.match(/^\/api\/favorites\/([^/]+)\/(on|off)$/);
    if (req.method === 'POST' && star) {
      if (!sameOrigin(req)) return crossSite(res);
      if (!RECIPE_NAME.test(star[1])) return send(res, 404, 'application/json', JSON.stringify({ error: 'no such chore' }));
      if (!favouritesFile) return send(res, 503, 'application/json', JSON.stringify({ error: 'no place to keep favourites (STATE_DIR)' }));
      const names = favourites();
      if (star[2] === 'on') names.add(star[1]);
      else names.delete(star[1]);
      mkdirSync(stateDir, { recursive: true });
      writeJsonAtomic(favouritesFile, [...names].sort().slice(0, 500));
      return send(res, 200, 'application/json', JSON.stringify({ favorite: star[2] === 'on' }));
    }
    // How many calls wait for the owner, for the number beside Approvals in
    // the menu and on the app's icon (badge.js). A gateway that does not
    // answer counts as none: the Approvals page says which one it was.
    if (req.method === 'GET' && path === '/api/approvals/count') {
      const waiting = gateways?.configured ? await gateways.pending() : NONE;
      return sendJson(res, 200, { pending: waiting.items.length });
    }
    const decision = path.match(/^\/api\/approvals\/([a-z0-9-]+)\/([^/]+)\/(approve|reject)$/);
    if (req.method === 'POST' && decision && APPROVAL_ID.test(decision[2])) {
      if (!sameOrigin(req)) return crossSite(res);
      if (!gateways?.configured) return send(res, 404, 'application/json', JSON.stringify({ error: 'no gateways' }));
      const [, name, id, verb] = decision;
      // A word to goose may come with the decision, so that a call rejected
      // for the wrong date can be corrected in the same breath.
      const note = await jsonBody(req);
      // A body that could not be read may have held a word for goose, and
      // deciding first would lose it without saying so.
      if (note === null) return send(res, 400, 'application/json', JSON.stringify({ error: 'a JSON body of at most 64 KB, or none' }));
      log(`${user} ${verb === 'approve' ? 'approves' : 'rejects'} ${name}/${id}`, { gateway: name, approval: id });
      let decided;
      try {
        decided = await gateways.decide(name, id, verb);
      } catch (err) {
        log(`gateway ${name}: ${err.message}`, { level: 'warn', gateway: name, error: err });
        return send(res, 502, 'application/json', JSON.stringify({ error: 'the gateway did not answer' }));
      }
      const body = { ...decided.body };
      const say = typeof note?.say === 'string' ? note.say.trim().slice(0, 500) : '';
      if (say && decided.status < 400) {
        // The decision stands whatever happens to the message: it is already
        // made, and a failed message must not read as a failed decision.
        try {
          if (!chats) throw new Error('the chat is off');
          // Nothing named: the newest conversation, which is the first one
          // the broker lists (see chats.mjs, which sorts by updatedAt).
          const where = typeof note.chat === 'string' && note.chat ? note.chat : (await chats.list())[0]?.id;
          if (!where || !CHAT_ID.test(where)) throw new Error('there is no conversation to tell');
          await chats.say(where, say);
          body.said = where;
          log(`${user} told ${where} why`);
        } catch (err) {
          body.said = false;
          body.sayError = err.status === 409 ? 'goose is still answering; say it in the chat in a moment' : err.message;
        }
      }
      return send(res, decided.status, 'application/json', JSON.stringify(body));
    }

    const recipe = path.match(/^\/recipes\/([^/]+)$/);
    if (req.method === 'GET' && recipe && RECIPE_NAME.test(recipe[1])) {
      const item = (await collect()).find(i => i.name === recipe[1]);
      if (!item) return send(res, 404, 'text/plain', 'no such recipe');
      return page(res, user, item.title, recipePage(item, listRuns(dataDir, item.name, 50), displayZone));
    }
    const run = path.match(/^\/recipes\/([^/]+)\/runs\/([^/]+)$/);
    if (req.method === 'GET' && run && RECIPE_NAME.test(run[1]) && RUN_ID.test(run[2])) {
      const record = readRun(dataDir, run[1], run[2]);
      if (!record) return send(res, 404, 'text/plain', 'no such run');
      const result = renderMarkdown(readRunFile(dataDir, run[1], run[2], 'result.md'));
      const { title } = recipeMeta(recipesDir, run[1]);
      const typical = record.status === 'running' ? typicalMs(listRuns(dataDir, run[1], 50)) : null;
      return page(res, user, `${title} run`, runPage(record, title, result, readRunFile(dataDir, run[1], run[2], 'run.log'), displayZone, Boolean(chats), typical));
    }
    // The end of a run's log, for the run page to follow while the run goes
    // on. `done` tells the page when to load itself anew for the answer.
    const tail = path.match(/^\/recipes\/([^/]+)\/runs\/([^/]+)\/log$/);
    if (req.method === 'GET' && tail && RECIPE_NAME.test(tail[1]) && RUN_ID.test(tail[2])) {
      const record = readRun(dataDir, tail[1], tail[2]);
      if (!record) return sendJson(res, 404, { error: 'no such run' });
      return sendJson(res, 200, { done: record.status !== 'running', log: readRunFile(dataDir, tail[1], tail[2], 'run.log').slice(-LOG_CHARS) });
    }
    // A conversation about one run: the run goes in front of the question, so
    // goose has what it wrote without anyone pasting it.
    const about = path.match(/^\/api\/recipes\/([^/]+)\/runs\/([^/]+)\/chat$/);
    if (req.method === 'POST' && about && RECIPE_NAME.test(about[1]) && RUN_ID.test(about[2])) {
      if (!sameOrigin(req)) return crossSite(res);
      if (!chats) return sendJson(res, 404, { error: 'the chat is off: goose serve is not configured' });
      const record = readRun(dataDir, about[1], about[2]);
      if (!record) return sendJson(res, 404, { error: 'no such run' });
      const body = await jsonBody(req);
      if (body === null) return sendJson(res, 400, { error: 'a JSON body of at most 64 KB' });
      if (typeof body.text !== 'string' || !body.text.trim()) return sendJson(res, 400, { error: 'text is empty' });
      // Refused rather than cut: a question that arrived half would be
      // answered as if it were whole.
      if (body.text.trim().length > QUESTION_CHARS) return sendJson(res, 400, { error: `a question of at most ${QUESTION_CHARS} characters` });
      if (body.chat !== undefined && body.chat !== null && body.chat !== '' && (typeof body.chat !== 'string' || !CHAT_ID.test(body.chat))) {
        return sendJson(res, 400, { error: 'no such conversation' });
      }
      const text = runPrompt({
        run: record,
        title: recipeMeta(recipesDir, about[1]).title,
        result: readRunFile(dataDir, about[1], about[2], 'result.md'),
        origin: allowedOrigin ?? '',
        question: body.text,
      });
      try {
        // A conversation of its own unless one was named, so a question about
        // a run never lands in the middle of something else by accident.
        const where = body.chat || (await chats.create()).id;
        await chats.say(where, text);
        log(`${user} asks about ${about[1]}/${about[2]} in ${where}`);
        return sendJson(res, 202, { chat: where });
      } catch (err) {
        log(`ask about ${about[1]}/${about[2]}: ${err.message}`, { level: 'warn', recipe: about[1], run: about[2], error: err });
        return sendJson(res, err.status ?? 502, { error: err.status ? err.message : 'goose did not answer' });
      }
    }
    // A file a job kept with a run: always a download, never shown inline.
    const file = path.match(/^\/recipes\/([^/]+)\/runs\/([^/]+)\/files\/([^/]+)$/);
    if (req.method === 'GET' && file && RECIPE_NAME.test(file[1]) && RUN_ID.test(file[2])) {
      let fileName;
      try {
        fileName = decodeURIComponent(file[3]);
      } catch {
        return send(res, 404, 'text/plain', 'no such file');
      }
      // The name is checked before it goes into the header: letters, digits,
      // dashes, underscores and one dot, so no quote can end the filename.
      const found = readRunAttachment(dataDir, file[1], file[2], fileName);
      if (!found) return send(res, 404, 'text/plain', 'no such file');
      return send(res, 200, found.type, found.bytes, {
        'content-disposition': `attachment; filename="${fileName}"`,
        'cache-control': 'no-store',
      });
    }
    const action = path.match(/^\/api\/recipes\/([^/]+)\/run$/);
    if (req.method === 'POST' && action && RECIPE_NAME.test(action[1])) return runNow(req, res, action[1]);
    return send(res, 404, 'text/plain', 'not found');
  }

  return {
    /** The 'request' handler. */
    async handle(req, res) {
      if (req.url === '/healthz') return send(res, 200, 'text/plain', 'ok');
      try {
        new URL(req.url, 'http://ui');
      } catch {
        return send(res, 400, 'text/plain', 'bad request');
      }
      const user = await identify(req);
      if (!user) return send(res, 403, 'text/plain', 'forbidden');
      try {
        await route(req, res, user);
      } catch (err) {
        log(`error on ${req.method} ${req.url.split('?')[0]}: ${err.message}`, { level: 'error', method: req.method, path: req.url.split('?')[0], error: err });
        if (!res.headersSent) send(res, 500, 'text/plain', 'something went wrong; see the log');
      }
    },

    /**
     * The 'upgrade' handler: there is nothing to upgrade to any more. The
     * browser no longer speaks to goose; the chat broker does.
     */
    upgrade(req, socket) {
      socket.on('error', () => socket.destroy());
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return Promise.resolve();
    },
  };
}

/** Starts the UI server. Resolves once it listens. */
export function startServer(deps, { port = 8080, host = '0.0.0.0' } = {}) {
  const app = createApp(deps);
  const log = deps.log ?? console.log;
  // Neither handler may take the process down: whatever escapes them ends
  // this one request or socket, and the line says what it was.
  const server = createServer((req, res) => {
    app.handle(req, res).catch(err => {
      log(`unhandled on ${req.method}: ${err.message}`, { level: 'error', method: req.method, error: err });
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  server.on('upgrade', (req, socket, head) => {
    app.upgrade(req, socket, head).catch(err => {
      log(`unhandled on upgrade: ${err.message}`, { level: 'error', error: err });
      socket.destroy();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
