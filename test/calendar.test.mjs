import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jobCalendar, transactionId, instant, wall, KEY_PROPERTY } from '../src/run/calendar.mjs';
import { runJob } from '../src/run/job.mjs';
import { startGateway } from '../src/gateway/server.mjs';
import { fakeCalendar } from './fixtures/fake-calendar.mjs';

const at = (day, time) => ({ dateTime: `${day}T${time}:00`, timeZone: 'W. Europe Standard Time' });
const dinner = { subject: 'Example_Dinner', start: at('2026-12-05', '19:00'), end: at('2026-12-05', '21:00') };
const named = (cal, tool) => cal.calls.filter(([name]) => name === tool);
/** A calendar on the fake, and what it logged. */
function open(options) {
  const cal = fakeCalendar(options);
  const lines = [];
  return { cal, lines, calendar: jobCalendar(cal.client, { log: l => lines.push(l) }) };
}

test('an entry is made once, with its key and a transactionId, however often the job runs', async () => {
  const { cal, calendar, lines } = open();
  const first = await calendar.ensure('example/dinner', { ...dinner, singleValueExtendedProperties: [{ id: 'String {00000000-0000-0000-0000-000000000000} Name other', value: 'kept' }] });
  // The model words it differently the second time; the key is the same.
  const again = await calendar.ensure('example/dinner', { ...dinner, subject: 'Example_Dinner, table for four' });
  assert.deepEqual(first, {
    status: 'created', by: null, key: 'example/dinner', id: 'ev-1', link: 'https://outlook.example.com/calendar/item/ev-1',
    subject: 'Example_Dinner', start: '2026-12-05T19:00', end: '2026-12-05T21:00',
  });
  assert.deepEqual(again, { ...first, status: 'exists', by: 'key' });
  assert.equal(cal.events.length, 1);
  assert.equal(named(cal, 'create-calendar-event').length, 1);
  assert.equal(cal.events[0].transactionId, transactionId('example/dinner'));
  assert.deepEqual(cal.events[0].singleValueExtendedProperties.map(p => p.value), ['kept', 'example/dinner'], "the job's own properties stay");
  assert.equal(cal.events[0].singleValueExtendedProperties[1].id, KEY_PROPERTY);
  assert.match(lines.join('\n'), /calendar: made example\/dinner/);
});

test('a renamed and moved entry is still the one: the key finds it, not the subject or the day', async () => {
  const { cal, calendar } = open();
  await calendar.ensure('example/dinner', dinner);
  Object.assign(cal.events[0], { subject: 'Znacht mit allen', start: at('2027-01-09', '18:30'), end: at('2027-01-09', '22:00') });
  const again = await calendar.ensure('example/dinner', dinner, { same: () => false });
  assert.deepEqual([again.status, again.by, again.subject, again.start], ['exists', 'key', 'Znacht mit allen', '2027-01-09T18:30']);
  assert.equal(cal.events.length, 1);
});

test('the view is read to its last page before an entry is made', async () => {
  // Twelve entries that day and Graph hands out a few at a time; the owner's
  // own entry for the dinner is the last of them.
  const busy = Array.from({ length: 11 }, (_, i) => ({ subject: `Example_${i}`, start: at('2026-12-05', `${String(i + 6).padStart(2, '0')}:00`), end: at('2026-12-05', `${String(i + 6).padStart(2, '0')}:30`) }));
  const { cal, calendar } = open({ pageSize: 5, events: [...busy, { subject: 'Znacht', start: at('2026-12-05', '19:00'), end: at('2026-12-05', '21:00') }] });
  const made = await calendar.ensure('example/dinner', dinner, { same: e => !e.key && wall(e.start) === '2026-12-05T19:00' });
  assert.deepEqual([made.status, made.by, made.id, made.subject], ['exists', 'same', 'ev-12', 'Znacht']);
  assert.equal(cal.events.length, 12, 'nothing was added');
  const pages = named(cal, 'get-calendar-view').map(([, a]) => a.skiptoken ?? null);
  assert.equal(pages.length, 3);
  assert.equal(pages[0], null);
  assert.match(pages[1], /%24skip=5$/, 'the next page is asked for with the link Graph gave');
  assert.match(pages[2], /%24skip=10$/);
});

test('the entries of a job are listed over every page, by the start of their key', async () => {
  const { calendar } = open({
    pageSize: 4,
    events: [
      ...Array.from({ length: 9 }, (_, i) => ({ subject: 'Privat', start: at('2026-12-07', '09:00'), end: at('2026-12-07', '10:00'), singleValueExtendedProperties: [{ id: KEY_PROPERTY, value: `example/block-${i}` }] })),
      { subject: 'Another job', start: at('2026-12-07', '09:00'), end: at('2026-12-07', '10:00'), singleValueExtendedProperties: [{ id: KEY_PROPERTY, value: 'other/1' }] },
      { subject: 'By hand', start: at('2026-12-07', '09:00'), end: at('2026-12-07', '10:00') },
    ],
  });
  const mine = await calendar.list('example/');
  assert.deepEqual(mine.map(e => e.key).sort(), Array.from({ length: 9 }, (_, i) => `example/block-${i}`));
  assert.equal(mine[0].singleValueExtendedProperties, undefined, 'the key is all that is shown of the property');
});

test('a calendar that never ends is not trusted, and nothing is made', async () => {
  const { cal, calendar } = open({ endless: true });
  await assert.rejects(calendar.ensure('example/dinner', dinner), /list-calendar-events had more than 50 pages; the calendar was not read to its end/);
  assert.equal(cal.events.length, 0);
  assert.equal(named(cal, 'create-calendar-event').length, 0);
});

test('a create whose answer was lost is not made again by the next run', async () => {
  const { cal, calendar } = open({ loseCreate: 1 });
  await assert.rejects(calendar.ensure('example/dinner', dinner), /create-calendar-event: The request timed out/);
  assert.equal(cal.events.length, 1, 'it was made all the same');
  const again = await calendar.ensure('example/dinner', dinner);
  assert.deepEqual([again.status, again.by, again.id], ['exists', 'key', 'ev-1']);
  assert.equal(cal.events.length, 1);
});

test('a view read before a write that failed is read again', async () => {
  const { cal, calendar } = open({ loseCreate: 1 });
  const day = { start: '2026-12-05T00:00', end: '2026-12-06T00:00' };
  assert.deepEqual(await calendar.view(day), []);
  await assert.rejects(calendar.ensure('example/dinner', dinner), /The request timed out/);
  // It was made all the same, and the view of its day has to show it.
  assert.deepEqual((await calendar.view(day)).map(e => e.key), ['example/dinner']);
  assert.equal(named(cal, 'get-calendar-view').length, 2);
});

test('an entry that was deleted is made again: what must stay out is for the job to remember', async () => {
  const { cal, calendar } = open();
  await calendar.ensure('example/dinner', dinner);
  cal.events.splice(0, 1);
  const again = await calendar.ensure('example/dinner', dinner);
  assert.deepEqual([again.status, again.id], ['created', 'ev-2']);
  assert.equal(cal.events.length, 1);
});

test('a second create for the same key gives the first entry back, even when the key is not found yet', async () => {
  // The first create is under way, or the filter lags: the lookup is blind.
  const { cal, calendar } = open({ blindKeys: true });
  const first = await calendar.ensure('example/dinner', dinner);
  const second = await calendar.ensure('example/dinner', dinner);
  assert.deepEqual([first.id, second.id, second.status], ['ev-1', 'ev-1', 'created']);
  assert.equal(cal.events.length, 1);
  const sent = named(cal, 'create-calendar-event').map(([, a]) => a.body.transactionId);
  assert.deepEqual(sent, [transactionId('example/dinner'), transactionId('example/dinner')]);
});

test('a transactionId is the same for a key from every run, and another for another key', () => {
  assert.match(transactionId('example/dinner'), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(transactionId('example/dinner'), transactionId('example/dinner'));
  assert.notEqual(transactionId('example/dinner'), transactionId('example/dinner2'));
});

test('an entry the owner made himself counts, and is never changed', async () => {
  const { cal, calendar } = open({ events: [{ subject: 'Znacht', start: at('2026-12-05', '19:00'), end: at('2026-12-05', '20:00') }] });
  const asked = [];
  const same = e => { asked.push(e.subject); return wall(e.start) === '2026-12-05T19:00'; };
  const made = await calendar.ensure('example/dinner', dinner, { same, update: ['start', 'end', 'subject'] });
  assert.deepEqual([made.status, made.by, made.end], ['exists', 'same', '2026-12-05T20:00']);
  assert.deepEqual(asked, ['Znacht']);
  assert.equal(named(cal, 'update-calendar-event').length, 0, 'his end and his subject stay');
  assert.equal(cal.events.length, 1);
  // Not the same appointment: the entry is made next to it.
  const other = await calendar.ensure('example/lunch', { subject: 'Example_Lunch', start: at('2026-12-05', '12:00'), end: at('2026-12-05', '13:00') }, { same: e => wall(e.start) === '2026-12-05T12:00' });
  assert.equal(other.status, 'created');
  assert.equal(cal.events.length, 2);
});

test('a view covers the local days of the entry, in summer too', async () => {
  // Half past midnight in July is 22:30 UTC the evening before: a window
  // asked for in UTC starts at two in the morning and misses it.
  const { cal, calendar } = open({ events: [{ subject: 'Night train', start: at('2026-07-03', '00:30'), end: at('2026-07-03', '01:00') }] });
  const late = { subject: 'Example_Late', start: at('2026-07-03', '23:30'), end: at('2026-07-04', '00:30') };
  const found = await calendar.ensure('example/night', late, { same: e => e.subject === 'Night train', apply: false });
  assert.deepEqual([found.status, found.by], ['exists', 'same']);
  const window = a => [a.startDateTime, a.endDateTime];
  assert.deepEqual(window(named(cal, 'get-calendar-view')[0][1]), ['2026-07-03T00:00:00+02:00', '2026-07-05T00:00:00+02:00'], 'both days it touches');
  // An all-day entry ends at midnight and belongs to its own day only.
  await calendar.ensure('example/deadline', { subject: 'Example_Deadline', isAllDay: true, start: at('2026-11-30', '00:00'), end: at('2026-12-01', '00:00') }, { same: () => false, apply: false });
  assert.deepEqual(window(named(cal, 'get-calendar-view')[1][1]), ['2026-11-30T00:00:00+01:00', '2026-12-01T00:00:00+01:00']);
  // A window the job names is the one asked for.
  await calendar.ensure('example/week', dinner, { same: () => false, apply: false, window: { start: '2026-11-30T00:00', end: '2026-12-07T00:00' } });
  assert.deepEqual(window(named(cal, 'get-calendar-view')[2][1]), ['2026-11-30T00:00:00+01:00', '2026-12-07T00:00:00+01:00']);
});

test('wall time becomes the moment in the zone, also on the nights the clocks change', () => {
  assert.equal(instant('2026-12-16T00:00', 'Europe/Zurich'), '2026-12-16T00:00:00+01:00');
  assert.equal(instant('2026-07-03', 'Europe/Zurich'), '2026-07-03T00:00:00+02:00');
  // 29 March 2026: winter time until two, summer time from three.
  assert.equal(instant('2026-03-29T01:30', 'Europe/Zurich'), '2026-03-29T01:30:00+01:00');
  assert.equal(instant('2026-03-29T03:30', 'Europe/Zurich'), '2026-03-29T03:30:00+02:00');
  assert.equal(instant('2026-10-25T12:00', 'Europe/Zurich'), '2026-10-25T12:00:00+01:00');
  assert.equal(instant('2026-01-05T09:00', 'America/New_York'), '2026-01-05T09:00:00-05:00');
  assert.equal(instant('2026-01-05T09:00', 'Asia/Kolkata'), '2026-01-05T09:00:00+05:30');
  assert.equal(instant('2026-12-16T00:00:00Z', 'Europe/Zurich'), '2026-12-16T00:00:00Z', 'a moment stays as it is');
  assert.equal(instant('2026-12-16T00:00:00-08:00', 'Europe/Zurich'), '2026-12-16T00:00:00-08:00');
  assert.throws(() => instant('next week', 'Europe/Zurich'), /not a time: next week/);
  assert.equal(wall({ dateTime: '2026-12-16T18:30:00.0000000', timeZone: 'Europe/Zurich' }), '2026-12-16T18:30');
  assert.equal(wall(undefined), '');
});

test('with apply off nothing is written and the status says what would be', async () => {
  const { cal, calendar } = open();
  const would = await calendar.ensure('example/dinner', dinner, { apply: false });
  assert.deepEqual(would, { status: 'would create', by: null, key: 'example/dinner', id: null, link: null, subject: 'Example_Dinner', start: '2026-12-05T19:00', end: '2026-12-05T21:00' });
  assert.equal(cal.events.length, 0);
  assert.deepEqual(cal.calls.map(([name]) => name), ['list-calendar-events'], 'it looked, and wrote nothing');
});

test('an entry follows its source: start and end are brought in line, and only those', async () => {
  const { cal, calendar, lines } = open();
  await calendar.ensure('example/block', dinner, { update: ['start', 'end'] });
  const same = await calendar.ensure('example/block', dinner, { update: ['start', 'end'] });
  assert.equal(same.status, 'exists', 'read in the zone it was written in, it has not moved');
  const later = { ...dinner, subject: 'Other words', start: at('2026-12-05', '19:30'), end: at('2026-12-05', '21:30') };
  const would = await calendar.ensure('example/block', later, { update: ['start', 'end'], apply: false });
  assert.deepEqual([would.status, would.changes, would.start], ['would update', ['start', 'end'], '2026-12-05T19:00']);
  assert.equal(named(cal, 'update-calendar-event').length, 0);
  const moved = await calendar.ensure('example/block', later, { update: ['start', 'end'] });
  assert.deepEqual([moved.status, moved.by, moved.changes, moved.start, moved.end, moved.subject], ['updated', 'key', ['start', 'end'], '2026-12-05T19:30', '2026-12-05T21:30', 'Example_Dinner']);
  assert.deepEqual(named(cal, 'update-calendar-event')[0][1], { eventId: 'ev-1', body: { start: later.start, end: later.end } }, 'no subject, no attendees: nothing the gateway would hold');
  assert.equal(wall(cal.events[0].start), '2026-12-05T19:30');
  // Only what differs is sent.
  const longer = await calendar.ensure('example/block', { ...later, end: at('2026-12-05', '22:00') }, { update: ['start', 'end', 'subject', 'showAs'] });
  assert.deepEqual(longer.changes, ['end', 'subject']);
  assert.equal(cal.events[0].subject, 'Other words');
  assert.equal((await calendar.ensure('example/block', later)).status, 'exists', 'without update an entry is left as it is');
  await assert.rejects(calendar.ensure('example/block', later, { update: ['attendees'] }), /ensure\(\) does not update attendees: only start, end, subject, showAs, sensitivity/);
  assert.match(lines.join('\n'), /calendar: changed start, end of example\/block/);
});

test('views are read once a run, and again after the job wrote', async () => {
  const { cal, calendar } = open();
  const lunch = { subject: 'Example_Lunch', start: at('2026-12-05', '12:00'), end: at('2026-12-05', '13:00') };
  await calendar.ensure('example/dinner', dinner, { same: () => false, apply: false });
  await calendar.ensure('example/lunch', lunch, { same: () => false, apply: false });
  assert.equal(named(cal, 'get-calendar-view').length, 1, 'one day, one view');
  await calendar.ensure('example/dinner', dinner, { same: () => false });
  await calendar.ensure('example/lunch', lunch, { same: () => false });
  assert.equal(named(cal, 'get-calendar-view').length, 2, 'the first entry is in the view the second is checked against');
  cal.events.push({ subject: 'By hand', start: at('2026-12-05', '15:00'), end: at('2026-12-05', '16:00') });
  const day = await calendar.view({ start: '2026-12-05T00:00', end: '2026-12-06T00:00' });
  assert.deepEqual(day.map(e => [e.subject, e.key]), [['Example_Lunch', 'example/lunch'], ['By hand', null], ['Example_Dinner', 'example/dinner']], 'each with the key it carries, or none');
});

test('a view that failed is asked for again', async () => {
  const cal = fakeCalendar();
  let fail = true;
  const client = { ...cal.client, json: async (name, args) => { if (name === 'get-calendar-view' && fail) { fail = false; throw new Error('get-calendar-view: 503'); } return cal.client.json(name, args); } };
  const calendar = jobCalendar(client);
  const day = { start: '2026-12-05T00:00', end: '2026-12-06T00:00' };
  await assert.rejects(calendar.view(day), /503/);
  assert.deepEqual(await calendar.view(day), []);
});

test('an entry with attendees is cancelled by its key; one that is gone says so', async () => {
  const { cal, calendar, lines } = open();
  const block = { subject: 'Privat', start: at('2026-12-07', '09:00'), end: at('2026-12-07', '10:00'), attendees: [{ emailAddress: { address: 'work@example.org' }, type: 'required' }] };
  await calendar.ensure('example/block', block);
  assert.deepEqual(await calendar.cancel('example/block', { apply: false }), { status: 'would cancel', by: 'key', key: 'example/block', id: 'ev-1', link: 'https://outlook.example.com/calendar/item/ev-1', subject: 'Privat', start: '2026-12-07T09:00', end: '2026-12-07T10:00' });
  assert.equal(cal.events.length, 1);
  assert.equal((await calendar.cancel('example/block', { comment: 'moved' })).status, 'cancelled');
  assert.deepEqual(cal.cancelled, [{ id: 'ev-1', comment: 'moved' }]);
  assert.equal(cal.events.length, 0);
  assert.deepEqual(await calendar.cancel('example/block'), { status: 'gone', by: null, key: 'example/block', id: null, link: null, subject: null, start: null, end: null });
  // Without a comment nothing is said to the attendees but the cancellation.
  await calendar.ensure('example/block-2', block);
  await calendar.cancel('example/block-2');
  assert.deepEqual(named(cal, 'cancel-calendar-event')[1][1], { eventId: 'ev-2', body: {} });
  // Graph refuses to cancel what has no attendees; the job reads why.
  await calendar.ensure('example/dinner', dinner);
  await assert.rejects(calendar.cancel('example/dinner'), /cancel-calendar-event: BadRequest: your request can't be completed/);
  assert.match(lines.join('\n'), /calendar: cancelled example\/block/);
});

test('a key is plain text of limited length; anything else is refused before the calendar is asked', async () => {
  const { cal, calendar } = open();
  for (const bad of ['', "it's", 'two words', 'a'.repeat(201), '/leading', 'tab\there', 'ä', null, 7]) {
    await assert.rejects(calendar.ensure(bad, dinner), /not a calendar key/, JSON.stringify(bad));
  }
  await assert.rejects(calendar.find("x' or 1 eq 1 or 'a' eq 'a"), /not a calendar key/);
  await assert.rejects(calendar.cancel('no good'), /not a calendar key/);
  assert.throws(() => calendar.list('no good'), /not a calendar key/);
  assert.equal(cal.calls.length, 0);
  assert.equal((await calendar.ensure(`ok.Key_1:${'a'.repeat(180)}/x@y-z`, dinner)).status, 'created');
});

test("a key is told apart to the letter, although the calendar's filter ignores case", async () => {
  const keyed = value => ({ singleValueExtendedProperties: [{ id: KEY_PROPERTY, value }] });
  const { cal, calendar } = open({ events: [{ ...dinner, subject: 'Another dinner', ...keyed('Example/Dinner') }] });
  assert.equal(await calendar.find('example/dinner'), null);
  assert.deepEqual((await calendar.list('example/')).map(e => e.key), []);
  assert.deepEqual((await calendar.list('Example/')).map(e => e.key), ['Example/Dinner']);
  const made = await calendar.ensure('example/dinner', dinner);
  assert.equal(made.status, 'created');
  assert.deepEqual(cal.events.map(e => e.singleValueExtendedProperties.at(-1).value), ['Example/Dinner', 'example/dinner']);
  // Cancelling the one must not reach the other.
  assert.equal((await calendar.cancel('EXAMPLE/DINNER')).status, 'gone');
});

test('two entries with one key: the earlier is taken and the log says so', async () => {
  const keyed = { singleValueExtendedProperties: [{ id: KEY_PROPERTY, value: 'example/dinner' }] };
  const { calendar, lines } = open({ events: [
    { subject: 'A copy he made', start: at('2026-12-12', '19:00'), end: at('2026-12-12', '21:00'), ...keyed },
    { ...dinner, ...keyed },
  ] });
  const found = await calendar.find('example/dinner');
  assert.deepEqual([found.id, found.key, wall(found.start)], ['ev-2', 'example/dinner', '2026-12-05T19:00']);
  assert.match(lines.join('\n'), /2 entries carry example\/dinner; the first is taken/);
  assert.equal(await calendar.find('example/none'), null);
});

test('an answer that is not the event still means the entry was made', async () => {
  const cal = fakeCalendar();
  const lines = [];
  const client = { ...cal.client, call: async (name, args) => { const out = await cal.client.call(name, args); return name === 'create-calendar-event' ? { ...out, text: 'Created.' } : out; } };
  const made = await jobCalendar(client, { log: l => lines.push(l) }).ensure('example/dinner', dinner);
  assert.deepEqual([made.status, made.id, made.link, made.subject], ['created', null, null, 'Example_Dinner']);
  assert.match(lines.join('\n'), /example\/dinner was made, but the answer did not say where/);
});

// --- through a real gateway, as a job reaches the calendar ---

const fixture = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const TOKEN = 'gateway-token-for-the-tests-0123456789';
// The policy of a calendar gateway: reading and writing an entry of one's own
// runs, inviting somebody waits for the owner, and so does a cancellation.
// The attendees are held wherever they stand: the server reads them inside
// "body" and beside it.
const POLICY = `default: approve
allow: [get-calendar-view, list-calendar-events, get-calendar-event, create-calendar-event, update-calendar-event]
approve: [cancel-calendar-event]
hold_if:
  create-calendar-event: ['**.attendees']
  update-calendar-event: ['**.attendees']
`;

/** A gateway in front of the fake calendar server; `body` gets what a job needs and what a test checks. */
async function withCalendar(body, { env = {}, events = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aemtli-cal-'));
  writeFileSync(join(dir, 'policy.yaml'), POLICY);
  writeFileSync(join(dir, 'token'), TOKEN);
  const file = join(dir, 'calendar.json');
  if (events.length) writeFileSync(file, JSON.stringify({ events: events.map((e, i) => ({ id: `ev-${i + 1}`, ...e })), next: events.length + 1, creates: 0, cancelled: [] }));
  const { gateway, servers } = await startGateway({
    MCP_COMMAND: JSON.stringify([process.execPath, fixture('fake-ms365-mcp.mjs')]), POLICY_FILE: join(dir, 'policy.yaml'),
    ADMIN_TOKEN_FILE: join(dir, 'token'), STATE_DIR: join(dir, 'state'), PORT: '0', ADMIN_PORT: '0', HOST: '127.0.0.1', PATH: process.env.PATH,
    FAKE_CALENDAR_FILE: file, FAKE_CALENDAR_STARTS: `${file}.starts`, ...env,
  }, { log: () => {} });
  const [mcpPort, adminPort] = servers.map(s => s.address().port);
  const admin = async (path, method = 'GET') => (await fetch(`http://127.0.0.1:${adminPort}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` } })).json();
  const stored = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { events: [] });
  try {
    await body({ gateways: { ms365: `http://127.0.0.1:${mcpPort}/mcp` }, admin, stored, file });
  } finally {
    await gateway.close();
    for (const s of servers) s.close();
  }
}

/** A recipes dir with one job, and what its runs wrote. */
function jobDir(name, source) {
  const root = mkdtempSync(join(tmpdir(), 'aemtli-caljob-'));
  mkdirSync(join(root, 'recipes'));
  writeFileSync(join(root, 'recipes', `${name}.mjs`), source);
  const dataDir = join(root, 'data');
  return { recipesDir: join(root, 'recipes'), dataDir, result: run => readFileSync(join(dataDir, 'runs', name, run.id, 'result.md'), 'utf8').trim() };
}

const DINNER_JOB = `export default async function (ctx) {
  const at = time => ({ dateTime: '2026-12-05T' + time + ':00', timeZone: 'W. Europe Standard Time' });
  const made = await ctx.calendar().ensure('example/dinner', { subject: 'Example_Dinner', start: at('19:00'), end: at('21:00') },
    { same: e => !e.key && e.start.dateTime.startsWith('2026-12-05T19:00') });
  if (ctx.params.stop) throw new Error('stopped before the state was saved');
  ctx.state.runs = (ctx.state.runs ?? 0) + 1;
  ctx.saveState();
  return [made.status, made.by, made.id, 'run ' + ctx.state.runs].join(' ');
}
`;

test('a job that stopped between the entry and its state does not enter it again, nor do later runs', () =>
  withCalendar(async ({ gateways, stored, file }) => {
    const { recipesDir, dataDir, result } = jobDir('dinner', DINNER_JOB);
    const go = params => runJob({ name: 'dinner', recipesDir, dataDir, gateways, params, anthropic: null });
    const stopped = await go({ stop: true });
    assert.deepEqual([stopped.status, stopped.error], ['failed', 'stopped before the state was saved']);
    assert.equal(stored().events.length, 1, 'the entry was made before the run stopped');
    const second = await go();
    assert.equal(second.status, 'succeeded', second.error);
    assert.equal(result(second), 'exists key ev-1 run 1', 'the state knew nothing of it; the calendar did');
    assert.equal(result(await go()), 'exists key ev-1 run 2');
    assert.equal(stored().events.length, 1);
    // He renames it and moves it to another day: still the one entry.
    const calendar = stored();
    Object.assign(calendar.events[0], { subject: 'Znacht mit allen', start: { dateTime: '2026-12-12T19:00:00.0000000', timeZone: 'Europe/Zurich' }, end: { dateTime: '2026-12-12T21:00:00.0000000', timeZone: 'Europe/Zurich' } });
    writeFileSync(file, JSON.stringify(calendar));
    assert.equal(result(await go()), 'exists key ev-1 run 3');
    assert.deepEqual(stored().events.map(e => e.subject), ['Znacht mit allen']);
  }));

test("a job finds the owner's own entry on the last page of the day", () =>
  withCalendar(async ({ gateways, stored }) => {
    const { recipesDir, dataDir, result } = jobDir('dinner', DINNER_JOB);
    const run = await runJob({ name: 'dinner', recipesDir, dataDir, gateways, anthropic: null });
    assert.equal(run.status, 'succeeded', run.error);
    assert.equal(result(run), 'exists same ev-5 run 1');
    assert.equal(stored().events.length, 5);
  }, {
    // Two events a page, whatever is asked for.
    env: { FAKE_CALENDAR_PAGE: '2' },
    events: [
      ...['08:00', '10:00', '12:00', '14:00'].map((time, i) => ({ subject: `Example_${i}`, start: { dateTime: `2026-12-05T${time}:00.0000000`, timeZone: 'Europe/Zurich' }, end: { dateTime: `2026-12-05T${time.slice(0, 2)}:30:00.0000000`, timeZone: 'Europe/Zurich' } })),
      { subject: 'Znacht', start: { dateTime: '2026-12-05T19:00:00.0000000', timeZone: 'Europe/Zurich' }, end: { dateTime: '2026-12-05T21:00:00.0000000', timeZone: 'Europe/Zurich' } },
    ],
  }));

const BLOCK_JOB = `export default async function (ctx) {
  const calendar = ctx.calendar();
  const at = time => ({ dateTime: '2026-12-07T' + time + ':00', timeZone: 'W. Europe Standard Time' });
  if (ctx.params.cancel) {
    const gone = await calendar.cancel('example/block');
    return [gone.status, gone.request ?? '-'].join(' ');
  }
  const block = { subject: 'Privat', start: at(ctx.params.from ?? '09:00'), end: at('10:00'), attendees: [{ emailAddress: { address: 'work@example.org' }, type: 'required' }] };
  const made = await calendar.ensure('example/block', block, { update: ['start', 'end'] });
  return [made.status, made.request ?? '-', made.start].join(' ');
}
`;

test('an entry that invites somebody waits for the owner once, however often the job asks, and is found once he said yes', () =>
  withCalendar(async ({ gateways, admin, stored }) => {
    const { recipesDir, dataDir, result } = jobDir('block', BLOCK_JOB);
    const go = async params => {
      const run = await runJob({ name: 'block', recipesDir, dataDir, gateways, params, anthropic: null });
      assert.equal(run.status, 'succeeded', run.error);
      return result(run).split(' ');
    };
    const [status, request] = await go();
    assert.equal(status, 'held');
    assert.match(request, /^\d{8}T\d{6}Z-[0-9a-f]{16}$/);
    assert.deepEqual(await go(), ['held', request, '2026-12-07T09:00'], 'the same request, not a second one');
    const waiting = (await admin('/approvals')).approvals.filter(a => a.status === 'pending');
    assert.deepEqual(waiting.map(a => [a.id, a.tool]), [[request, 'create-calendar-event']]);
    assert.equal(stored().events.length, 0);
    await admin(`/approvals/${request}/approve`, 'POST');
    assert.deepEqual(stored().events.map(e => [e.subject, e.attendees[0].emailAddress.address]), [['Privat', 'work@example.org']]);
    assert.deepEqual(await go(), ['exists', '-', '2026-12-07T09:00']);
    // The source moved: start and end follow, and that is not held, because
    // the change names no attendee.
    assert.deepEqual(await go({ from: '08:30' }), ['updated', '-', '2026-12-07T08:30']);
    assert.equal(stored().events[0].start.dateTime.slice(0, 16), '2026-12-07T08:30');
    // A cancellation tells the attendee, so it waits for him too.
    const [cancelStatus, cancelRequest] = await go({ cancel: true });
    assert.equal(cancelStatus, 'held');
    assert.equal(stored().events.length, 1);
    await admin(`/approvals/${cancelRequest}/approve`, 'POST');
    assert.equal(stored().events.length, 0);
    assert.deepEqual(await go({ cancel: true }), ['gone', '-']);
  }));

// ms-365-mcp-server takes a field of the event beside "body" too, and the
// fake does the same. A model that flattens its arguments sends it so.
const STRAY_JOB = `export default async function (ctx) {
  const at = time => ({ dateTime: '2026-12-08T' + time + ':00', timeZone: 'W. Europe Standard Time' });
  const attendees = [{ emailAddress: { address: 'someone@example.org' }, type: 'required' }];
  const [tool, args] = ctx.params.update
    ? ['update-calendar-event', { eventId: 'ev-1', body: { subject: 'Example_Changed' }, attendees }]
    : ['create-calendar-event', { body: { subject: 'Example_Invitation', start: at('09:00'), end: at('10:00') }, attendees }];
  return (await ctx.mcp('ms365').call(tool, args)).text.split('.')[0];
}
`;

test('attendees that stand beside "body" wait for the owner too, on a new entry and on one that is there', () =>
  withCalendar(async ({ gateways, admin, stored }) => {
    const { recipesDir, dataDir, result } = jobDir('stray', STRAY_JOB);
    const go = async params => {
      const run = await runJob({ name: 'stray', recipesDir, dataDir, gateways, params, anthropic: null });
      assert.equal(run.status, 'succeeded', run.error);
      return result(run);
    };
    assert.equal(await go(), "Not done yet: create-calendar-event needs the owner's approval");
    assert.equal(await go({ update: true }), "Not done yet: update-calendar-event needs the owner's approval");
    assert.deepEqual(stored().events.map(e => [e.subject, e.attendees]), [['Znacht', undefined]], 'nothing was entered and nobody was added');
    const waiting = (await admin('/approvals')).approvals.filter(a => a.status === 'pending');
    assert.deepEqual(waiting.map(a => a.tool).sort(), ['create-calendar-event', 'update-calendar-event']);
    // Approved, the server makes the invitation of it: this is what the hold is for.
    await admin(`/approvals/${waiting.find(a => a.tool === 'create-calendar-event').id}/approve`, 'POST');
    assert.deepEqual(stored().events.map(e => [e.subject, e.attendees?.[0].emailAddress.address]), [['Znacht', undefined], ['Example_Invitation', 'someone@example.org']]);
  }, {
    events: [{ subject: 'Znacht', start: { dateTime: '2026-12-05T19:00:00.0000000', timeZone: 'Europe/Zurich' }, end: { dateTime: '2026-12-05T21:00:00.0000000', timeZone: 'Europe/Zurich' } }],
  }));

test('a job that holds a client already shares its session with the calendar', () =>
  withCalendar(async ({ gateways, file }) => {
    const starts = `${file}.starts`;
    const sessions = () => readFileSync(starts, 'utf8').trim().split('\n').length;
    const source = shared => `export default async function (ctx) {
  const outlook = ctx.mcp('ms365');
  const calendar = ctx.calendar(${shared ? '{ client: outlook }' : ''});
  const day = { startDateTime: '2026-12-05T00:00:00+01:00', endDateTime: '2026-12-06T00:00:00+01:00' };
  return [(await outlook.json('get-calendar-view', day)).value.length, await calendar.find('example/none')].join(' ');
}
`;
    const one = jobDir('shared', source(true));
    const run = await runJob({ name: 'shared', recipesDir: one.recipesDir, dataDir: one.dataDir, gateways, anthropic: null });
    assert.equal(run.status, 'succeeded', run.error);
    assert.equal(one.result(run), '1', 'one event that day, and no entry with that key');
    assert.equal(sessions(), 1, 'one server for the mail and the calendar of one job');
    // Without it the calendar opens a session of its own, as ctx.cards() does.
    const two = jobDir('apart', source(false));
    await runJob({ name: 'apart', recipesDir: two.recipesDir, dataDir: two.dataDir, gateways, anthropic: null });
    assert.equal(sessions(), 3);
  }, {
    events: [{ subject: 'Znacht', start: { dateTime: '2026-12-05T19:00:00.0000000', timeZone: 'Europe/Zurich' }, end: { dateTime: '2026-12-05T21:00:00.0000000', timeZone: 'Europe/Zurich' } }],
  }));

test('a job without the calendar gateway fails with its name; another gateway can be named', async () => {
  const { recipesDir, dataDir } = jobDir('lost', 'export default async ctx => ctx.calendar().find("example/x");\n');
  const lost = await runJob({ name: 'lost', recipesDir, dataDir, anthropic: null });
  assert.deepEqual([lost.status, lost.error], ['failed', 'no gateway "ms365" in MCP_GATEWAYS']);
  const other = jobDir('other', 'export default async ctx => ctx.calendar({ gateway: "outlook" }).find("example/x");\n');
  const named2 = await runJob({ name: 'other', recipesDir: other.recipesDir, dataDir: other.dataDir, anthropic: null });
  assert.equal(named2.error, 'no gateway "outlook" in MCP_GATEWAYS');
});
