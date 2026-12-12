// What a credential looks like in a line of text, and how it is blanked.
// Two readers use this: the cluster server, which hands a pod's log to a
// model, and the logger, whose lines leave the pod for a log store. Neither
// is a guarantee, both are a backstop: the first line of defence is not to
// write a secret into a line at all.

// Names whose value is a secret, in key=value, "key": "value" and --key value.
const SECRET_NAMES = 'token|password|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|credential|signature';
// A value in quotes, as a pattern's second group (the quote) and what is
// between: up to the same quote again, spaces and commas included, past
// whatever a backslash escapes. A quote that is never closed ends with its
// line.
const QUOTED = String.raw`(["'])(?:\\.|(?!\2)[^\\\n])+\2?`;

/** The patterns, with `names` as the alternation of key names to blank. */
function patterns(names) {
  return [
    // Private keys, whole blocks.
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[a private key, blanked]'],
    // Authorization and cookie headers, as text or as JSON.
    [/(["']?(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token|digest)?\s*)[^\s"',;]+/gi, '$1[blanked]'],
    [/(["']?(?:set-)?cookie["']?\s*[:=]\s*["']?)[^"'\n]+/gi, '$1[blanked]'],
    // Credentials in a URL: the whole user part, up to the last @ before the
    // path. A password with an @ of its own does not end at the first one.
    [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, '$1[blanked]@'],
    // key=value and "key": "value" for names that hold secrets. A value in
    // quotes goes whole; one without ends at whitespace, or at what a list or
    // a query string puts after a value.
    [new RegExp(`((?:^|[\\s"',;{(&?])["']?[\\w.-]*(?:${names})["']?\\s*[:=]\\s*)(?:${QUOTED}|[^\\s"',;&)}]+)`, 'gi'), '$1$2[blanked]$2'],
    // --token x, --password=x, --password "x y".
    [new RegExp(`(--[\\w-]*(?:token|password|secret|key)[\\w-]*[=\\s]+)(?:${QUOTED}|\\S+)`, 'gi'), '$1$2[blanked]$2'],
    // Tokens that say what they are by their prefix.
    [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[\w-]{20,}|sk-[A-Za-z0-9]{20,}|xox[abprs]-[\w-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|cfat_[\w-]{20,}|tk_[A-Za-z0-9]{20,})\b/g, '[a token, blanked]'],
    [/\b(eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})\b/g, '[a JWT, blanked]'],
  ];
}

// A pod's log, read by a model: a one-time code (an OAuth `code=`) is blanked
// as well, at the price of blanking every other value called "code".
const FOR_A_READ_LOG = patterns(`${SECRET_NAMES}|code`);
// The logger's own lines keep `code`, which is how an error says what it was
// (ECONNREFUSED, 503). In exchange a URL loses its whole query string, and a
// bearer token is blanked wherever it stands, not only after "authorization".
const FOR_A_LOG_LINE = [
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"'<>]+)\?[^\s"'<>]*/gi, '$1?[blanked]'],
  [/\b(bearer\s+)[\w.~+/=-]{8,}/gi, '$1[blanked]'],
  ...patterns(SECRET_NAMES),
];

/** A log with what looks like a credential blanked, at most `max` characters from the end. */
export function redact(text, max = 12_000) {
  let out = String(text);
  for (const [pattern, replacement] of FOR_A_READ_LOG) out = out.replace(pattern, replacement);
  return out.slice(-max);
}

/** One value of a log line with what looks like a credential blanked, at most `max` characters from the start. */
export function blank(text, max = 2_000) {
  // Cut first as well: a megabyte that strayed into a log call is not worth
  // eight passes over all of it.
  const whole = String(text);
  let end = whole.length;
  if (end > max * 4) {
    end = max * 4;
    // Not through a word, though: half a credential is nothing a pattern
    // knows, and with enough blanked before it, it would be shown. A word
    // that began within what is shown anyway is cut where it is.
    let word = end;
    while (word > 0 && /\S/.test(whole[word - 1])) word -= 1;
    if (word >= max) end = word;
  }
  let out = whole.slice(0, end);
  for (const [pattern, replacement] of FOR_A_LOG_LINE) out = out.replace(pattern, replacement);
  return end < whole.length || out.length > max ? `${out.slice(0, max)}…` : out;
}
