// Outlook's calendar as ms-365-mcp-server hands it to a job, kept in memory
// or in a file: the six tools the calendar helper calls, with Graph's ways
// that matter to it.
//
// - A view and a list come in pages. Without `top` a page has ten events,
//   as Graph's does, and the rest is behind @odata.nextLink, which pages
//   with $skip and goes back in as `skiptoken`.
// - Times come back in UTC unless `timezone` asks for the zone.
// - A named property is only in an answer that expands it, and a list can be
//   filtered by its value (eq and startswith, the two Graph documents). The
//   filter compares without regard to case, as Graph's does.
// - A create with a transactionId that an entry already has gives that entry
//   back and makes nothing. Once that entry is gone, the same transactionId
//   makes a new one, as Graph does.
//
// It keeps one time zone: every start and end is wall time there.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const ZONE = 'Europe/Zurich';
// The two names Graph takes for the zone: the IANA one and Windows' own.
const ZONE_NAMES = new Set([ZONE, 'W. Europe Standard Time']);
const FILTER = /^singleValueExtendedProperties\/Any\(ep: ep\/id eq '([^']+)' and (?:ep\/value eq '([^']*)'|startswith\(ep\/value, '([^']*)'\))\)$/;
const EXPAND = /^singleValueExtendedProperties\(\$filter=id eq '([^']+)'\)$/;

const parts = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** A moment as wall time in the zone, to the minute. */
function wallOf(moment) {
  const at = new Date(moment);
  if (Number.isNaN(at.getTime())) throw new Error(`BadRequest: not a date and time: ${moment}`);
  const p = Object.fromEntries(parts.formatToParts(at).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** Wall time in the zone as the same moment in UTC, to the minute. */
function utcOf(wall) {
  // The zone is one or two hours ahead: try both and keep the one that reads
  // back as the wall time asked for.
  for (const hours of [1, 2]) {
    const moment = new Date(`${wall}:00Z`).getTime() - hours * 3600_000;
    if (wallOf(moment) === wall) return new Date(moment).toISOString().slice(0, 16);
  }
  throw new Error(`no such time in ${ZONE}: ${wall}`);
}

const minute = at => String(at?.dateTime ?? '').slice(0, 16);
// ms-365-mcp-server takes a field of the event that stands beside "body" and
// puts it into the request (its "body field fallback"; what "body" holds
// itself wins). The fake does the same, so a test can see what a policy that
// looks into "body" alone lets through.
const EVENT_FIELDS = ['subject', 'start', 'end', 'attendees', 'location', 'showAs', 'sensitivity', 'categories', 'isAllDay'];
const withStray = (body, beside) => ({ ...Object.fromEntries(EVENT_FIELDS.filter(name => beside[name] !== undefined).map(name => [name, beside[name]])), ...body });

/**
 * `events` are there from the start. `pageSize` caps a page whatever `top`
 * asks. `file` keeps everything between processes, for a server that the
 * gateway starts anew for each session. `loseCreate: n` makes the n-th create
 * happen and then answer with an error, as a timeout does. `blindKeys` makes
 * the filter by property find nothing, as an index that lags would.
 * `endless` keeps naming a next page.
 */
export function fakeCalendar({ events = [], pageSize = 1000, file, loseCreate = 0, blindKeys = false, endless = false } = {}) {
  let state = { events: structuredClone(events), next: 1, creates: 0, cancelled: [] };
  if (file && existsSync(file)) state = JSON.parse(readFileSync(file, 'utf8'));
  const save = () => { if (file) writeFileSync(file, JSON.stringify(state)); };
  for (const e of state.events) e.id ??= `ev-${state.next++}`;
  const calls = [];

  /** An event as an answer shows it: the selected fields, the zone asked for, the property expanded. */
  function shape(event, { select, expand, timezone }) {
    const { singleValueExtendedProperties: properties = [], transactionId, ...fields } = event;
    const names = select ? new Set(['id', ...String(select).split(',').map(s => s.trim())]) : null;
    const out = Object.fromEntries(Object.entries(fields).filter(([name]) => !names || names.has(name)));
    for (const edge of ['start', 'end']) {
      if (!out[edge]) continue;
      out[edge] = timezone === ZONE
        ? { dateTime: `${minute(out[edge])}:00.0000000`, timeZone: ZONE }
        : { dateTime: `${utcOf(minute(out[edge]))}:00.0000000`, timeZone: 'UTC' };
    }
    // Only an app that set a transactionId gets it back, and only when it asks.
    if (transactionId && names?.has('transactionId')) out.transactionId = transactionId;
    const wanted = EXPAND.exec(String(expand ?? ''))?.[1];
    const shown = properties.filter(p => p.id === wanted);
    if (shown.length) out.singleValueExtendedProperties = shown;
    return out;
  }

  /** One page of `list`, and the link to the next. */
  function page(list, a, path) {
    const size = Math.min(a.top ?? 10, pageSize);
    let from = 0;
    if (a.skiptoken !== undefined) {
      const skip = /(?:\$|%24)skip=(\d+)/.exec(String(a.skiptoken))?.[1];
      if (skip === undefined) throw new Error('invalid_skiptoken: the value passed as skiptoken has no $skip to page with');
      from = Number(skip);
    }
    const value = list.slice(from, from + size).map(e => shape(e, a));
    const more = endless || from + size < list.length;
    return { value, ...(more ? { '@odata.nextLink': `https://graph.example.com/v1.0${path}?%24top=${size}&%24skip=${from + size}` } : {}) };
  }

  const byStart = (a, b) => minute(a.start).localeCompare(minute(b.start));
  const one = id => {
    const event = state.events.find(e => e.id === id);
    if (!event) throw new Error(`ErrorItemNotFound: the specified object was not found in the store (${id})`);
    return event;
  };

  /** Start and end as the store keeps them: wall time in the zone. */
  function times(body) {
    const out = {};
    for (const edge of ['start', 'end']) {
      if (!body[edge]) continue;
      if (!ZONE_NAMES.has(body[edge].timeZone)) throw new Error(`the fake keeps one zone and was given ${body[edge].timeZone}`);
      out[edge] = { dateTime: `${minute(body[edge])}:00.0000000`, timeZone: ZONE };
    }
    return out;
  }

  const tools = {
    'get-calendar-view'(a) {
      if (!a.startDateTime || !a.endDateTime) throw new Error('BadRequest: startDateTime and endDateTime are required');
      const from = wallOf(a.startDateTime);
      const to = wallOf(a.endDateTime);
      return page(state.events.filter(e => minute(e.end) > from && minute(e.start) < to).sort(byStart), a, '/me/calendarView');
    },
    'list-calendar-events'(a) {
      let list = state.events;
      if (a.filter !== undefined) {
        const [, id, exact, prefix] = FILTER.exec(a.filter) ?? [];
        if (!id) throw new Error(`BadRequest: the fake does not know this filter: ${a.filter}`);
        const value = e => e.singleValueExtendedProperties?.find(p => p.id === id)?.value?.toLowerCase();
        list = blindKeys ? [] : list.filter(e => (exact !== undefined ? value(e) === exact.toLowerCase() : value(e)?.startsWith(prefix.toLowerCase())));
      }
      return page([...list].sort(byStart), a, '/me/events');
    },
    'get-calendar-event'(a) {
      return shape(one(a.eventId), a);
    },
    'create-calendar-event'({ body: given = {}, ...beside }) {
      const body = withStray(given, beside);
      if (!body.start || !body.end) throw new Error('BadRequest: an event needs a start and an end');
      const twin = body.transactionId && state.events.find(e => e.transactionId === body.transactionId);
      if (twin) return shape(twin, { timezone: ZONE });
      const event = { ...body, ...times(body), id: `ev-${state.next++}` };
      event.webLink = `https://outlook.example.com/calendar/item/${event.id}`;
      state.events.push(event);
      state.creates += 1;
      save();
      if (state.creates === loseCreate) throw new Error('The request timed out');
      return shape(event, { timezone: ZONE });
    },
    'update-calendar-event'({ eventId, body: given = {}, ...beside }) {
      const body = withStray(given, beside);
      const event = one(eventId);
      // Graph says so itself: a transactionId is set once.
      if (body.transactionId) throw new Error('BadRequest: transactionId cannot be changed');
      Object.assign(event, body, times(body));
      save();
      return shape(event, { timezone: ZONE });
    },
    'cancel-calendar-event'({ eventId, body = {} }) {
      const event = one(eventId);
      if (!event.attendees?.length) throw new Error("BadRequest: your request can't be completed. You need to be an organizer to cancel a meeting.");
      state.events.splice(state.events.indexOf(event), 1);
      state.cancelled.push({ id: eventId, comment: body.Comment ?? null });
      save();
      return {};
    },
  };

  /** What ctx.mcp() gives a job, straight onto the tools. */
  const client = {
    async call(name, args = {}) {
      calls.push([name, structuredClone(args)]);
      try {
        return { text: JSON.stringify(tools[name](args)), isError: false };
      } catch (err) {
        return { text: err.message, isError: true };
      }
    },
    async json(name, args = {}) {
      const { text, isError } = await client.call(name, args);
      if (isError) throw new Error(`${name}: ${text.slice(0, 300)}`);
      return JSON.parse(text);
    },
  };

  return { tools, client, calls, get events() { return state.events; }, get cancelled() { return state.cancelled; } };
}
