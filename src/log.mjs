// The log: one line per event on stdout, where a pod's log goes, as JSON with
// the same few fields everywhere, so a log store can filter by them:
//
//   time, level, component, message, then what the event is about
//   (recipe, run, gateway, tool, ms, status, bytes, error { message, code, stack })
//
// The line starts with the time and the message, so `kubectl logs` still reads
// as a log. On a terminal, or with LOG_FORMAT=text, it is plain text instead.
//
// What must never be in a line: a secret, a token, the text of a letter or a
// mail, the value of a tool's argument. So a caller logs names and sizes
// (`sizes` below), and the logger is the backstop: a field whose name says it
// is a secret is blanked, a field called `arguments`, `args`, `params`,
// `body`, `input` or `content` is reduced to its names and its size, and
// every string is searched for what looks like a credential (redact.mjs) and
// cut.
//
// A logger is a function, `log(message, fields)`, and that is its whole
// contract: every module here takes one as an option and a test passes
// `line => lines.push(line)`. `fields.level` is "warn" or "error" where the
// line is one, and `fields.error` an Error.
import { hostname } from 'node:os';
import { blank } from './redact.mjs';

const LEVELS = new Set(['info', 'warn', 'error']);
// A field of one of these names is a secret whatever it holds.
const SECRET_KEY = /(token|secret|password|passwd|pwd|authorization|cookie|credential|signature|api[_-]?key|access[_-]?key|private[_-]?key)$/i;
// A field of one of these names is what a caller handed on: only its shape is kept.
const PAYLOAD_KEY = /^(arguments|args|params|body|input|content)$/i;
const MAX_DEPTH = 6;
const MAX_ITEMS = 30;
const MAX_STACK = 4_000;

/**
 * What a value looks like without saying what it is: the names in it and its
 * size as JSON. For a tool's arguments, a request body, a result.
 */
export function sizes(value) {
  let bytes = 0;
  try {
    bytes = Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value) ?? '');
  } catch {
    // Something that cannot be written as JSON has no size to tell.
  }
  const names = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).slice(0, MAX_ITEMS) : undefined;
  return { ...(names ? { names } : {}), bytes };
}

/**
 * An error without its words: its name, its code and where it was thrown.
 * For an error whose message was written by someone else, a job or a tool,
 * and may repeat what they were working on.
 */
export function errorOutline(err) {
  const code = err?.code ?? err?.cause?.code ?? err?.status;
  // The stack begins with the error's name and message; the frames are code,
  // not data. A message can run over several lines, and one of them may read
  // like a frame, so what the error says is taken off before the frames are
  // picked out.
  const stack = String(err?.stack ?? '');
  const message = String(err?.message ?? '');
  const said = stack.indexOf(message);
  const frames = (said < 0 ? stack : stack.slice(said + message.length)).split('\n').filter(line => /^\s+at /.test(line)).join('\n');
  return {
    name: err?.name ?? 'Error',
    ...(code === undefined ? {} : { code }),
    ...(frames ? { stack: frames.slice(0, MAX_STACK) } : {}),
  };
}

/** An error as a log field: what it says, its code, and where it was thrown. */
function errorField(err) {
  if (!(err instanceof Error)) return { message: blank(typeof err === 'string' ? err : JSON.stringify(err) ?? String(err), 500) };
  const { name, ...outline } = errorOutline(err);
  return {
    ...(name !== 'Error' ? { name } : {}),
    message: blank(err.message, 500),
    ...(err.cause instanceof Error && err.cause.message ? { cause: blank(err.cause.message, 300) } : {}),
    ...outline,
  };
}

/** A field's value, made safe to write: blanked, reduced or cut, never thrown on. */
function clean(key, value, depth = 0) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (SECRET_KEY.test(key)) return '[blanked]';
  if (PAYLOAD_KEY.test(key)) return sizes(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'string') return blank(value);
  if (value instanceof Error) return errorField(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return { bytes: value.byteLength };
  if (depth >= MAX_DEPTH) return '[cut]';
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map(item => clean('', item, depth + 1) ?? null);
  const out = {};
  for (const [k, v] of Object.entries(value).slice(0, MAX_ITEMS)) {
    const cleaned = clean(k, v, depth + 1);
    if (cleaned !== undefined) out[k] = cleaned;
  }
  return out;
}

/** One event as text, for a terminal: time, level, component, message, then key=value. */
function asText({ time, level, component, message, ...rest }) {
  const stack = rest.error?.stack;
  const flat = Object.entries(rest).map(([k, v]) => {
    // An error in one word or sentence: what it said, or else what it was.
    const shown = k === 'error' && v && typeof v === 'object' ? `${v.message ?? v.name}${v.code === undefined ? '' : ` (${v.code})`}` : v;
    return `${k}=${typeof shown === 'string' && !/[\s"=]/.test(shown) ? shown : JSON.stringify(shown)}`;
  });
  return `${[time, level.toUpperCase().padEnd(5), component, message, ...flat].join(' ')}${stack ? `\n${stack}` : ''}`;
}

/**
 * A logger for `component` ("web", "gateway", "job"), with `fields` on every
 * line. `write` takes a finished line with its newline; `format` is "json" or
 * "text". `log.child(fields)` is the same logger with more fields on every line.
 */
export function createLogger({ component, fields = {}, write = line => process.stdout.write(line), format = 'json', now = () => new Date() } = {}) {
  const base = clean('', fields) ?? {};
  function log(message, more = {}) {
    try {
      const { level, ...given } = more && typeof more === 'object' && !(more instanceof Error) ? more : { error: more };
      const event = {
        time: now().toISOString(),
        level: LEVELS.has(level) ? level : (given.error ? 'error' : 'info'),
        component,
        message: blank(String(message ?? '').replace(/\s*\n\s*/g, ' | ')),
        ...base,
        ...clean('', given),
      };
      write(`${format === 'text' ? asText(event) : JSON.stringify(event)}\n`);
    } catch (err) {
      // A line that cannot be written must not take down what it reports on.
      try {
        write(`${JSON.stringify({ time: new Date().toISOString(), level: 'error', component, message: `a log line could not be written: ${err.message}` })}\n`);
      } catch {
        // Nowhere left to say it.
      }
    }
  }
  log.child = extra => createLogger({ component, fields: { ...fields, ...extra }, write, format, now });
  return log;
}

/** LOG_FORMAT if it names a format; else text on a terminal and JSON in a pod. */
export function logFormat(env = process.env, stream = process.stdout) {
  if (env.LOG_FORMAT === 'json' || env.LOG_FORMAT === 'text') return env.LOG_FORMAT;
  return stream.isTTY ? 'text' : 'json';
}

/**
 * The name a gateway logs under: GATEWAY_NAME, or what the pod is called
 * without the suffixes Kubernetes adds and without the "mcp-" every gateway
 * starts with ("aemtli-mcp-epost-7c9f8d6b5-x2x4q" is "epost").
 */
export function gatewayName(env = process.env, host = hostname()) {
  if (env.GATEWAY_NAME) return env.GATEWAY_NAME;
  return String(host).replace(/-[a-z0-9]{6,10}-[a-z0-9]{5}$/, '').replace(/^(?:.*-)?mcp-/, '') || 'gateway';
}
