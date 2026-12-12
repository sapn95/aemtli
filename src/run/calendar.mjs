// Calendar entries a job makes once. A job that reads the same letter, list
// or mail again must not enter its appointment again, and what it compared
// before making an entry used to be the subject: the wording of a model, or a
// line the owner then edited. Four entries for one dinner came of that.
//
// So each entry carries a key the job chooses, and the job finds the entry
// again by that key and by nothing else. The key lives in the entry itself,
// in a named property of the job's own (Graph's singleValueExtendedProperties):
// no client shows it, and a rename or a move leaves it alone. Whether it
// travels with an invitation depends on how the mail leaves Exchange, so a
// key says nothing the invitation does not. The entry is created with a
// transactionId made from the key, so a create that is repeated while the
// first is still under way gives the one entry back instead of a second.
//
// The transactionId guards a create only while its entry stands. Once the
// owner has deleted the entry, Graph makes a new one for the same
// transactionId (measured in December 2026; its documentation does not say),
// so ensure() brings back what he removed unless the job remembers that it
// made it. A job that must not do that keeps the key in ctx.state.
//
// Graph compares the value of a named property without regard to case: asked
// for "dinner/a" it also answers with the entry keyed "Dinner/A" (measured as
// well). A key is told apart to the letter, so every answer is checked again
// here.
//
// Everything goes through the calendar gateway, as goose's own calls do, so
// an entry with attendees still waits for the owner where the policy says so.
// The tool names and arguments are those of ms-365-mcp-server.
import { createHash } from 'node:crypto';

/**
 * The named property the key is kept in. The GUID is aemtli's own namespace
 * for such properties and must never change: entries are found by it.
 */
export const KEY_PROPERTY = 'String {92d13819-100f-47af-ba4d-097f48d981f7} Name aemtli-key';

// A key goes into an OData filter and into a URL, so it is kept to characters
// that mean nothing in either. A job hashes whatever else it has.
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/;
const EXPAND = `singleValueExtendedProperties($filter=id eq '${KEY_PROPERTY}')`;
const SELECT = 'subject,start,end,isAllDay,showAs,sensitivity,isCancelled,webLink,categories,location';
// Graph hands out ten events a page unless asked for more, and names the next
// page in @odata.nextLink. Fifty pages of a hundred is more than a calendar
// holds in any window a job reads; past that the answer is not trusted.
const PAGE = 100;
const MAX_PAGES = 50;
// What the gateway answers for a call it holds (heldText in
// gateway/server.mjs). The tests go through a real gateway, so a change of
// that wording fails them.
const HELD = /^Not done yet: \S+ needs the owner's approval\. The call is waiting as request (\S+)/;
const INSTANT = /(?:Z|[+-]\d{2}:\d{2})$/;
// What ensure() may bring in line on an entry that is there. Graph hands a
// place or an attendee back with more in it than was sent, so those would
// look changed on every run and be written again each time.
const UPDATABLE = new Set(['start', 'end', 'subject', 'showAs', 'sensitivity']);

/** A Graph dateTimeTimeZone as wall time to the minute: "2026-12-16T18:30". */
export const wall = at => String(at?.dateTime ?? '').slice(0, 16);

/** The transactionId for a key: the same from every run, in the shape Graph's examples have. */
export function transactionId(key) {
  const h = createHash('sha256').update(`aemtli-key:${key}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** How many minutes `zone` is ahead of UTC at the moment `ms`. */
function offsetAt(ms, zone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - ms) / 60_000;
}

/**
 * Wall time in `zone` ("2026-12-16T00:00") as the moment Graph is asked
 * about: the same digits with the zone's offset. A view asked for in UTC
 * starts an hour or two late in Switzerland and misses what lies before.
 */
export function instant(wallTime, zone) {
  const text = String(wallTime);
  if (INSTANT.test(text)) return text;
  const [y, mo, d, h = 0, mi = 0] = text.split(/\D+/).map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  if (!Number.isFinite(guess)) throw new Error(`not a time: ${wallTime}`);
  // Asked twice: on the two nights a year the clocks change, the offset at
  // the first guess is not the one at the answer.
  const off = offsetAt(guess - offsetAt(guess, zone) * 60_000, zone);
  const two = n => String(Math.trunc(Math.abs(n))).padStart(2, '0');
  return `${new Date(guess).toISOString().slice(0, 16)}:00${off < 0 ? '-' : '+'}${two(off / 60)}:${two(off % 60)}`;
}

/** The day after "YYYY-MM-DD". */
function nextDay(day) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** The local days an event covers, as a window for a view. */
function daysOf(event) {
  const from = wall(event.start).slice(0, 10);
  const end = wall(event.end);
  // An entry that ends at midnight ends with the day before, as all-day ones do.
  const to = end.endsWith('T00:00') && end.slice(0, 10) > from ? end.slice(0, 10) : nextDay(end.slice(0, 10) || from);
  return { start: `${from}T00:00`, end: `${to}T00:00` };
}

/** An event as Graph sent it, with the key it carries, or null. */
function keyed(event) {
  const { singleValueExtendedProperties: properties, ...rest } = event;
  return { ...rest, key: properties?.find(p => p.id === KEY_PROPERTY)?.value ?? null };
}

/**
 * `client` is ctx.mcp('ms365'). `zone` is the time zone every time is read
 * in, and the one a job writes its entries' start and end in: wall times are
 * compared as text.
 */
export function jobCalendar(client, { zone = 'Europe/Zurich', log = () => {} } = {}) {
  // Views read in this run, by window. A job that enters ten rows of one day
  // reads that day once; whatever the job writes empties it.
  const views = new Map();

  const checked = key => {
    if (typeof key !== 'string' || !KEY.test(key)) throw new Error(`not a calendar key: ${JSON.stringify(key)} (letters, digits and . _ : / @ -, 200 at most)`);
    return key;
  };

  /** Every page of a list or a view: the calendar is read to its end or not at all. */
  async function all(tool, args) {
    const events = [];
    let next = null;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const answer = await client.json(tool, next ? { ...args, skiptoken: next } : args);
      events.push(...(answer.value ?? []));
      next = answer['@odata.nextLink'] ?? null;
      if (!next) return events.map(keyed);
    }
    throw new Error(`${tool} had more than ${MAX_PAGES} pages; the calendar was not read to its end`);
  }

  const byProperty = (test, select) => all('list-calendar-events', {
    filter: `singleValueExtendedProperties/Any(ep: ep/id eq '${KEY_PROPERTY}' and ${test})`,
    select, expand: EXPAND, top: PAGE, timezone: zone,
  });

  /** The entry that carries `key`, or null. Found wherever the owner moved it. */
  async function find(key, { select = SELECT } = {}) {
    const hits = (await byProperty(`ep/value eq '${checked(key)}'`, select))
      // The filter ignores case; a key does not.
      .filter(e => e.key === key)
      .sort((a, b) => wall(a.start).localeCompare(wall(b.start)));
    // Never made by this module; a copy the owner made by hand carries the key too.
    if (hits.length > 1) log(`calendar: ${hits.length} entries carry ${key}; the first is taken`);
    return hits[0] ?? null;
  }

  /**
   * Every event between `start` and `end` (wall time in the zone, or a moment
   * with its offset), repeating ones as their single dates, each with its
   * `key` or null.
   */
  function view({ start, end, select = SELECT }) {
    const window = { startDateTime: instant(start, zone), endDateTime: instant(end, zone) };
    const id = `${window.startDateTime}|${window.endDateTime}|${select}`;
    if (!views.has(id)) {
      views.set(id, all('get-calendar-view', { ...window, select, expand: EXPAND, top: PAGE, timezone: zone }).catch(err => {
        // A view that failed is asked for again by the next call.
        views.delete(id);
        throw err;
      }));
    }
    return views.get(id);
  }

  /** What a job is told about an entry. */
  const told = (status, by, key, e, more = {}) => ({
    status, by, key,
    id: e?.id ?? null,
    link: e?.webLink ?? null,
    subject: e?.subject ?? null,
    start: e ? wall(e.start) : null,
    end: e ? wall(e.end) : null,
    ...more,
  });

  /** Calls a tool that writes. Resolves with { held, request } or { held: false, text }. */
  async function write(tool, args) {
    let answer;
    try {
      answer = await client.call(tool, args);
    } finally {
      // Also when the call failed: a create whose answer was lost has changed
      // the calendar all the same, and a view read before it no longer holds.
      views.clear();
    }
    if (answer.isError) throw new Error(`${tool}: ${answer.text.slice(0, 300)}`);
    const held = HELD.exec(answer.text);
    return held ? { held: true, request: held[1] } : { held: false, text: answer.text };
  }

  return {
    find,
    view,

    /** The entries whose key starts with `prefix`: all a job ever made, to follow what became of them. */
    list(prefix, { select = SELECT } = {}) {
      // The filter ignores case; a key does not.
      return byProperty(`startswith(ep/value, '${checked(prefix)}')`, select).then(found => found.filter(e => e.key?.startsWith(prefix)));
    },

    /**
     * Makes sure the calendar holds the entry for `key`. `event` is the body
     * Graph creates an event from.
     *
     * - An entry with the key is there: it stays, whatever its subject says
     *   now. With `update` (a list out of start, end, subject, showAs and
     *   sensitivity) those fields are brought in line with `event` when they
     *   differ.
     * - `same(existing)` recognises an entry without the key as this one: the
     *   owner's own, an invitation, or one from before the key. It is asked
     *   about every event in `window` ({ start, end }, the days of `event`
     *   unless given) and such an entry is never changed.
     * - Otherwise the entry is made, with the key and its transactionId.
     *
     * With `apply: false` nothing is written and the status says what would
     * be. Resolves with { status, by, key, id, link, subject, start, end }:
     * status is "created", "exists", "updated" or "held" (the gateway holds
     * the call for the owner; `request` names it), or "would create" and
     * "would update"; `by` is "key" or "same" for an entry that was there.
     */
    async ensure(key, event, { same, window, update = [], apply = true } = {}) {
      const unknown = update.filter(field => !UPDATABLE.has(field));
      if (unknown.length) throw new Error(`ensure() does not update ${unknown.join(', ')}: only ${[...UPDATABLE].join(', ')}`);
      const there = await find(checked(key));
      if (there) {
        const changes = {};
        for (const field of update) {
          const differs = field === 'start' || field === 'end'
            ? wall(there[field]) !== wall(event[field])
            : JSON.stringify(there[field] ?? null) !== JSON.stringify(event[field] ?? null);
          if (differs) changes[field] = event[field];
        }
        const fields = Object.keys(changes);
        if (!fields.length) return told('exists', 'key', key, there);
        if (!apply) return told('would update', 'key', key, there, { changes: fields });
        const done = await write('update-calendar-event', { eventId: there.id, body: changes });
        log(`calendar: ${done.held ? 'the gateway holds the change of' : 'changed'} ${fields.join(', ')} of ${key}`);
        return told(done.held ? 'held' : 'updated', 'key', key, { ...there, ...changes }, { changes: fields, ...(done.held ? { request: done.request } : {}) });
      }
      if (same) {
        const twin = (await view(window ?? daysOf(event))).find(e => same(e));
        if (twin) return told('exists', 'same', key, twin);
      }
      if (!apply) return told('would create', null, key, event);
      const done = await write('create-calendar-event', {
        body: {
          ...event,
          transactionId: transactionId(key),
          singleValueExtendedProperties: [...(event.singleValueExtendedProperties ?? []), { id: KEY_PROPERTY, value: key }],
        },
      });
      if (done.held) {
        log(`calendar: the gateway holds ${key} as request ${done.request}`);
        return told('held', null, key, event, { request: done.request });
      }
      // The server answers with the event as Graph made it; an answer that
      // is not JSON still means the entry is there.
      let made = {};
      try {
        made = JSON.parse(done.text);
      } catch {
        log(`calendar: ${key} was made, but the answer did not say where`);
      }
      log(`calendar: made ${key}`);
      return told('created', null, key, { ...event, id: made.id, webLink: made.webLink });
    },

    /**
     * Cancels the entry for `key`: its attendees are told, and it leaves the
     * calendar. For an entry with attendees; Graph refuses it for one
     * without. Resolves with { status }: "cancelled", "held", "gone" when no
     * entry carries the key, or "would cancel" with `apply: false`.
     */
    async cancel(key, { comment, apply = true } = {}) {
      const there = await find(checked(key));
      if (!there) return told('gone', null, key, null);
      if (!apply) return told('would cancel', 'key', key, there);
      const done = await write('cancel-calendar-event', { eventId: there.id, body: comment ? { Comment: comment } : {} });
      log(`calendar: ${done.held ? 'the gateway holds the cancellation of' : 'cancelled'} ${key}`);
      return told(done.held ? 'held' : 'cancelled', 'key', key, there, done.held ? { request: done.request } : {});
    },
  };
}
