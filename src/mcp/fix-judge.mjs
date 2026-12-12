// The judge of a fix: which change to a manifest ämtli may merge without a
// person.
//
// A fix is written from what the cluster says, and part of that is written
// by strangers: a log line, an event, the name of an image. So nothing here
// trusts who wrote a change, or why. It reads each file before and after,
// and calls the change harmless only when it can show that all of it is
// this:
//
// - at most four values change, over all files;
// - each is one of a short list of numbers in a workload (a memory or CPU
//   limit or request, a probe's timing, a deadline), found by its place in
//   the parsed document and by nothing else;
// - none is in the pod of a plain Job, which Kubernetes does not let anyone
//   change once the Job exists, and no container's resources are raised in a
//   pod that sets resources for all its containers together;
// - each goes up, to at most twice what it was, and stays under a cap;
// - and no other byte of the file is different: with the old values put
//   back, the new text is the old text.
//
// The last rule is why the list of what is refused can be so short. A
// changed comment, a moved line, a new key, another document, other quotes:
// each is a difference besides the values, so none needs a rule of its own.
// What still needs one is a value that reaches a second place (an anchor, an
// alias, a merge key, a tag that changes what the text means), a line that
// carries two keys, and a file that kustomize or Helm reads as something
// other than a manifest.
//
// Three callers share the one list, so they cannot disagree: judgeFix rules
// on a finished change, readDocuments says which of these values a document
// has, and raiseValue writes one new value into a text.

import { isAlias, isMap, isScalar, isSeq, parseAllDocuments, visit } from 'yaml';

/** A change that needs no person touches at most this many values. */
export const MAX_VALUES = 4;
// More reasons than this tell the person who reads them nothing new.
const MAX_REASONS = 6;

// Every amount is a BigInt of thousandths of the smallest step of its kind.
// "1.5Gi" and "1536Mi" are then the same number exactly, and no rounding
// decides whether a value went up.
const STEPS = 1000n;
const unit = (scale, fraction = true) => ({ scale, fraction });
const UNITS = {
  // Bytes. Kubernetes writes a thousand as a small k: a capital K is not a
  // quantity, and the API server refuses it.
  memory: new Map([
    ['', unit(1n)], ['k', unit(1000n)], ['M', unit(1000n ** 2n)], ['G', unit(1000n ** 3n)],
    ['Ki', unit(1024n)], ['Mi', unit(1024n ** 2n)], ['Gi', unit(1024n ** 3n)],
  ]),
  // Millicores: "0.5" and "500m" are the same amount.
  cpu: new Map([['', unit(1000n)], ['m', unit(1n, false)]]),
  // Seconds and counts are whole numbers.
  count: new Map([['', unit(1n, false)]]),
};
const WORDS = { memory: 'an amount of memory', cpu: 'an amount of CPU', count: 'a whole number' };
// Digits, at most three after the point, and a unit. No sign, no exponent,
// no leading zero and no underscore: YAML 1.1 and 1.2 read those
// differently, and the cluster's parser is not the one used here.
const NUMBER = /^(0|[1-9][0-9]{0,14})(?:\.([0-9]{1,3}))?([A-Za-z]{0,2})$/;

/**
 * `raw` as an amount of `kind` (memory, cpu or count), or null when it is
 * not written the way this judge reads.
 */
function amount(kind, raw) {
  const m = NUMBER.exec(raw);
  const suffix = m && UNITS[kind].get(m[3]);
  if (!suffix || (m[2] !== undefined && !suffix.fraction)) return null;
  return { value: (BigInt(m[1]) * STEPS + BigInt((m[2] ?? '').padEnd(3, '0'))) * suffix.scale, suffix: m[3], whole: m[2] === undefined };
}

/**
 * `value` written in the unit of `like`, rounded down: in whole units when
 * `like` was written in whole units.
 */
function spell(kind, value, like) {
  let steps = value / UNITS[kind].get(like.suffix).scale;
  if (like.whole) steps -= steps % STEPS;
  const rest = (steps % STEPS).toString().padStart(3, '0').replace(/0+$/, '');
  return `${steps / STEPS}${rest ? `.${rest}` : ''}${like.suffix}`;
}

const least = (a, b) => (a < b ? a : b);

// What may be raised, and how far. A limit may stand higher than a request,
// because a request is what the scheduler sets aside on a node.
const CAPS = { limits: { memory: '2Gi', cpu: '2' }, requests: { memory: '1Gi', cpu: '1' } };
const PROBES = ['livenessProbe', 'readinessProbe', 'startupProbe'];
const TIMINGS = { timeoutSeconds: '600', periodSeconds: '600', initialDelaySeconds: '600', failureThreshold: '60' };
const GRACE = '600';
const POD = ['spec', 'template', 'spec'];
const CRON_POD = ['spec', 'jobTemplate', 'spec', 'template', 'spec'];
// A plain Job is the one workload whose pod is not on the list. Kubernetes
// refuses every change to spec.template of a Job that exists, so a raised
// limit there is a manifest the API server turns down, and a refused
// manifest stops the whole sync of its application: the one thing a
// harmless change must not do. The Job's own deadline may be updated while
// it runs, and stays. A CronJob's pod may change, because it is the pattern
// for Jobs that are still to come.
const JOB_POD = "a Job's pod cannot be changed once the Job exists, and Kubernetes refuses a manifest that tries";
// Resources a pod sets for all its containers together bound each
// container's own: Kubernetes refuses a container limit above the pod's, and
// container requests that add up to more than the pod's. Those sums are not
// worked out here, so in such a pod a container's resources wait for a
// person.
const POD_LEVEL = "the pod sets resources for all its containers together, and a container's own have to fit under those";
// The kinds, each with the group Kubernetes itself serves it from (a custom
// resource may borrow the name), where its pod is, its own deadlines, and
// the place under which nothing may change at all.
const WORKLOADS = new Map([
  ['Deployment', { api: 'apps/v1', pod: POD, own: [] }],
  ['StatefulSet', { api: 'apps/v1', pod: POD, own: [] }],
  ['DaemonSet', { api: 'apps/v1', pod: POD, own: [] }],
  ['Job', { api: 'batch/v1', pod: null, fixed: 'spec.template', own: [[['spec', 'activeDeadlineSeconds'], '14400']] }],
  ['CronJob', {
    api: 'batch/v1',
    pod: CRON_POD,
    own: [[['spec', 'jobTemplate', 'spec', 'activeDeadlineSeconds'], '14400'], [['spec', 'startingDeadlineSeconds'], '3600']],
  }],
]);

// A step of a path that is no plain text key: such a path is never on the
// list, whatever it looks like when printed.
const ODD = Symbol('a key that is not plain text');
const PLAIN_KEY = /^[A-Za-z][A-Za-z0-9]*$/;
/** A path as `fixes_find` lists it and `fixes_raise` takes it. */
const AT = /^[A-Za-z][A-Za-z0-9]*(?:\[(?:0|[1-9][0-9]{0,3})\])?(?:\.[A-Za-z][A-Za-z0-9]*(?:\[(?:0|[1-9][0-9]{0,3})\])?)*$/;

const cut = (text, max = 60) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
/** "1 line", "2 lines". */
const many = (n, thing) => `${n} ${thing}${n === 1 ? '' : 's'}`;
const quote = text => JSON.stringify(cut(text, 40));

/** A path the way a person writes it: `spec.containers[0].resources.limits.memory`. */
function show(path) {
  let out = '';
  for (const step of path) {
    if (typeof step === 'number') out += `[${step}]`;
    else if (typeof step === 'string' && PLAIN_KEY.test(step)) out += `${out ? '.' : ''}${step}`;
    else out += `[${typeof step === 'string' ? quote(step) : '?'}]`;
  }
  return out || 'the document';
}

/**
 * Why nothing at `at` (a path as `show` prints it) of this workload may
 * change, or null.
 */
const whyFixed = (workload, at) => (workload.fixed && (at === workload.fixed || at.startsWith(`${workload.fixed}.`)) ? JOB_POD : null);

/** The piece of `source` a node was read from: for a scalar its token, quotes included. */
const piece = (source, node) => (node?.range ? source.slice(node.range[0], node.range[1]) : '');

/** A scalar that is plain text, as a string; anything else is null. */
const word = node => (isScalar(node) && typeof node.value === 'string' ? node.value : null);

/** The value under the text key `key` of a mapping. */
function under(node, key) {
  if (!isMap(node)) return undefined;
  return node.items.find(pair => word(pair.key) === key)?.value ?? undefined;
}

/**
 * The node at `path` (text keys and list positions), and whether a flow
 * collection lies on the way to it.
 */
function reach(root, path) {
  let node = root;
  let flow = false;
  for (const step of path) {
    if (node == null) return null;
    flow ||= Boolean(node.flow);
    node = typeof step === 'number' ? (isSeq(node) ? node.items[step] : undefined) : under(node, step);
  }
  return node == null ? null : { node, flow };
}

/**
 * Why a document the parser took cannot be loaded all the same, or null.
 * The parser used here lets an alias stand without an anchor before it and
 * only says so when the document is turned into values; every other reader
 * of the file, the cluster's among them, refuses it.
 */
function whyNotLoaded(doc) {
  let why = null;
  visit(doc, {
    Alias(_, node) {
      if (node.resolve(doc)) return undefined;
      why = `Unresolved alias *${cut(node.source, 40)}: no anchor of that name is set before it`;
      return visit.BREAK;
    },
  });
  return why;
}

/** The first document of `docs` that cannot be loaded, as its reason, or null. */
function whyNoneLoaded(docs) {
  for (const doc of docs) {
    const why = whyNotLoaded(doc);
    if (why) return why;
  }
  return null;
}

/** Every document of a text, or why it does not parse cleanly. */
function parse(text) {
  const docs = parseAllDocuments(text);
  // An empty stream is an array with the stream's own errors on it.
  for (const part of docs.length ? docs : [docs]) {
    const bad = part.errors?.[0] ?? part.warnings?.[0];
    if (bad) return { why: cut(String(bad.message).split('\n')[0], 160) };
  }
  const why = whyNoneLoaded(docs);
  return why ? { why } : { docs: [...docs] };
}

/** Why `text` is not YAML, in the parser's words, or null. */
export function yamlProblem(text) {
  const docs = parseAllDocuments(String(text ?? ''));
  for (const part of docs.length ? docs : [docs]) {
    if (part.errors?.[0]) return cut(String(part.errors[0].message).split('\n')[0], 160);
  }
  return whyNoneLoaded(docs);
}

/** What a document says it is, and the workload rules for it, if it is one. */
function facts(doc) {
  const root = doc.contents;
  const kind = word(under(root, 'kind'));
  const meta = under(root, 'metadata');
  const workload = WORKLOADS.get(kind);
  return {
    root,
    kind,
    name: word(under(meta, 'name')),
    namespace: word(under(meta, 'namespace')),
    workload: workload && word(under(root, 'apiVersion')) === workload.api ? workload : null,
  };
}

/**
 * Every value of the list that this workload has: where it is, what it
 * counts, its cap, for a container's value the container, and for a
 * container's resources why they are held (`held`), if they are.
 */
function knobsOf(root, workload) {
  const found = [];
  const add = (path, kind, cap, field, more = {}) => {
    const at = reach(root, path);
    if (at && isScalar(at.node)) found.push({ path, at: show(path), node: at.node, flow: at.flow, kind, cap, field, ...more });
  };
  for (const [path, cap] of workload.own) add(path, 'count', cap, path.at(-1));
  // A plain Job has no pod on the list: see JOB_POD.
  if (!workload.pod) return found;
  add([...workload.pod, 'terminationGracePeriodSeconds'], 'count', GRACE, 'terminationGracePeriodSeconds');
  const held = reach(root, [...workload.pod, 'resources']) ? POD_LEVEL : null;
  for (const list of ['containers', 'initContainers']) {
    const items = reach(root, [...workload.pod, list])?.node;
    if (!isSeq(items)) continue;
    items.items.forEach((container, index) => {
      const here = [...workload.pod, list, index];
      const more = { container: { list, index, name: word(under(container, 'name')) } };
      for (const side of ['limits', 'requests']) {
        for (const resource of ['memory', 'cpu']) add([...here, 'resources', side, resource], resource, CAPS[side][resource], `resources.${side}.${resource}`, { ...more, side, resource, held });
      }
      // An init container has no probes, unless it is a sidecar; those wait
      // for a person.
      if (list !== 'containers') return;
      for (const probe of PROBES) {
        for (const [timing, cap] of Object.entries(TIMINGS)) add([...here, probe, timing], 'count', cap, `${probe}.${timing}`, more);
      }
    });
  }
  return found;
}

/**
 * Why the values of a document cannot be judged one by one, or null. An
 * anchor carries a value to every alias of it, a merge key copies a whole
 * mapping, and a tag or a directive changes what the same text means. An
 * alias needs no rule of its own: parse() takes no document with an alias
 * that has no anchor before it, so where there is an alias, its anchor is
 * found here.
 */
function whyShared(doc) {
  if (doc.directives?.yaml?.explicit || Object.keys(doc.directives?.tags ?? {}).length > 1) return 'the document sets YAML directives, which change how its text is read';
  let why = null;
  const look = node => {
    if (why || node == null) return;
    if (node.anchor) why = 'the document uses an anchor, so a value may stand in two places';
    else if (node.tag) why = 'the document uses a tag, which changes what a value means';
    else if (isMap(node)) {
      for (const pair of node.items) {
        if (isScalar(pair.key) && pair.key.value === '<<') why = 'the document uses a merge key, which copies a whole mapping';
        look(pair.key);
        look(pair.value);
      }
    } else if (isSeq(node)) node.items.forEach(look);
  };
  look(doc.contents);
  return why;
}

/**
 * A scalar as it is written: its text without quotes, and the quote. Null
 * for one that spans lines or is a block.
 */
function written(source, node) {
  const token = piece(source, node);
  if (token.includes('\n')) return null;
  if (node.type === 'PLAIN') return { raw: token, quote: '' };
  if (node.type === 'QUOTE_DOUBLE' || node.type === 'QUOTE_SINGLE') return { raw: token.slice(1, -1), quote: token[0] };
  return null;
}

/** Why the way a value is written keeps it from being judged, or null. */
function whyNotPlain(knob, token) {
  if (knob.flow) return 'it sits in a flow collection ({ ... } or [ ... ]), where a line carries more than one value';
  if (!token) return 'it is not written on one line, plain or in quotes';
  if (knob.kind === 'count' && token.quote) return 'it is written in quotes, and Kubernetes wants a number here';
  return null;
}

/** Why `to` is not a raise of `from` that needs no person, or null. */
function whyNotARaise(knob, from, to) {
  const was = amount(knob.kind, from);
  const now = amount(knob.kind, to);
  if (!was) return `${quote(from)} is not ${WORDS[knob.kind]} as this judge reads one`;
  if (!now) return `${quote(to)} is not ${WORDS[knob.kind]} as this judge reads one`;
  if (now.value <= was.value) return `${to} is not above ${from}, and only a raise needs no person`;
  if (now.value > was.value * 2n) return `${to} is more than twice ${from}`;
  if (now.value > amount(knob.kind, knob.cap).value) return `${to} is above ${knob.cap}, the most ämtli sets on its own`;
  return null;
}

/** The request for a container's limit, or the limit for its request. */
const partner = (knobs, knob) => knobs.find(k => k.side && k.side !== knob.side && k.resource === knob.resource
  && k.container.list === knob.container.list && k.container.index === knob.container.index);

/** The amount a value stands at in `source`, or null when it cannot be read. */
function standing(knob, source) {
  const token = written(source, knob.node);
  return token && amount(knob.kind, token.raw);
}

/**
 * Why a container's request would stand above its limit, or null. The API
 * server refuses such a pod, and a refused manifest stops the whole sync.
 */
function whyAboveLimit(knobs, knob, source) {
  const other = knob.side && partner(knobs, knob);
  // A request is held to a limit that may stand elsewhere: in the base a
  // patch is laid over, or in a LimitRange of the namespace. So it goes up
  // on its own only where its limit stands beside it.
  if (!other) return knob.side === 'requests' ? `no limit for ${knob.resource} stands beside the request, so a raised request cannot be held to one here` : null;
  const [request, limit] = (knob.side === 'requests' ? [knob, other] : [other, knob]).map(k => standing(k, source));
  if (!request || !limit) return `the request and the limit for ${knob.resource} cannot be compared`;
  return request.value > limit.value ? `the request for ${knob.resource} would stand above its limit` : null;
}

/**
 * The highest value a raise of this one field may carry it to, written like
 * the value that is there, or null when it cannot go up on its own.
 */
function upTo(knob, knobs, source, shared) {
  const token = written(source, knob.node);
  if (shared || knob.held || whyNotPlain(knob, token)) return null;
  const now = amount(knob.kind, token.raw);
  if (!now) return null;
  let most = least(now.value * 2n, amount(knob.kind, knob.cap).value);
  const other = knob.side && partner(knobs, knob);
  if (knob.side === 'requests' && !other) return null;
  if (other) {
    const beside = standing(other, source);
    if (!beside) return null;
    if (knob.side === 'requests') most = least(most, beside.value);
    // A request already above what the limit can reach is not put right by
    // raising the limit as far as it goes.
    else if (beside.value > most) return null;
  }
  const text = spell(knob.kind, most, now);
  return amount(knob.kind, text).value > now.value ? text : null;
}

/**
 * Walks two documents side by side. Everything but the text of a scalar has
 * to be the same; a scalar whose text differs is noted as changed.
 */
function compare(a, b, path, found) {
  const where = show(path);
  if (a == null || b == null) {
    if ((a == null) !== (b == null)) found.reasons.push(`a value is added or removed at ${where}`);
    return;
  }
  if ((a.anchor ?? '') !== (b.anchor ?? '') || (a.tag ?? '') !== (b.tag ?? '')) found.reasons.push(`an anchor or a tag changes at ${where}`);
  if (isAlias(a) || isAlias(b)) {
    if (!isAlias(a) || !isAlias(b) || a.source !== b.source) found.reasons.push(`an alias changes at ${where}`);
  } else if (isMap(a) && isMap(b)) {
    if (a.items.length !== b.items.length) {
      found.reasons.push(`a key is ${b.items.length > a.items.length ? 'added' : 'removed'} at ${where}`);
      return;
    }
    a.items.forEach((pair, i) => {
      const [was, now] = [piece(found.before, pair.key), piece(found.after, b.items[i].key)];
      if (was !== now) found.reasons.push(`the key ${quote(was)} becomes ${quote(now)} at ${where}: keys are not moved, renamed or requoted`);
      else compare(pair.value, b.items[i].value, [...path, word(pair.key) ?? ODD], found);
    });
  } else if (isSeq(a) && isSeq(b)) {
    if (a.items.length !== b.items.length) {
      found.reasons.push(`an item is ${b.items.length > a.items.length ? 'added' : 'removed'} at ${where}`);
      return;
    }
    a.items.forEach((item, i) => compare(item, b.items[i], [...path, i], found));
  } else if (isScalar(a) && isScalar(b)) {
    if (a.type !== b.type) found.reasons.push(`the way the value at ${where} is quoted changes`);
    else if (piece(found.before, a) !== piece(found.after, b)) found.changed.push({ path, a, b, doc: found.doc });
  } else found.reasons.push(`the value at ${where} becomes another kind of thing`);
}

/** Why a file is not one this judge rules on, by its name alone, or null. */
export function whyNotAManifest(path) {
  const name = String(path).split('/').pop();
  if (!/\.ya?ml$/.test(name)) return 'it is not a YAML file';
  if (/^kustomization\.ya?ml$/i.test(name)) return 'it is a kustomization, which says what is deployed at all';
  if (/^values(?:[.-].*)?\.ya?ml$/i.test(name) || /\.values\.ya?ml$/i.test(name)) return 'it is a Helm values file, where a path means what the chart makes of it';
  return null;
}

/** The first line on which two texts differ, counted from 1. */
function firstDifference(want, got) {
  const [a, b] = [want.split('\n'), got.split('\n')];
  const at = a.findIndex((line, i) => line !== b[i]);
  return (at < 0 ? a.length : at) + 1;
}

/** One file of a fix: adds its changed values to `changes`, and why it is not harmless to `reasons`. */
function judgeFile({ path, before, after }, changes, reasons) {
  const file = cut(path, 120);
  const no = why => reasons.push(`${file}: ${why}`);
  if (typeof before !== 'string') return no('the file is new, and a fix that needs no person adds none');
  if (typeof after !== 'string') return no('the file is removed');
  const named = whyNotAManifest(path);
  if (named) return no(named);
  const [was, now] = [parse(before), parse(after)];
  if (was.why) return no(`it does not parse as it stands: ${was.why}`);
  if (now.why) return no(`it does not parse: ${now.why}`);
  if (was.docs.length !== now.docs.length) return no(`it holds ${many(was.docs.length, 'document')} before and ${now.docs.length} after`);
  const lines = [before, after].map(text => text.split('\n').length);
  if (lines[0] !== lines[1]) return no(`it has ${many(lines[0], 'line')} before and ${lines[1]} after: lines are added or removed`);

  const found = { before, after, changed: [], reasons: [], doc: 0 };
  was.docs.forEach((doc, i) => {
    found.doc = i;
    compare(doc.contents, now.docs[i].contents, [], found);
  });
  if (found.reasons.length) return found.reasons.forEach(no);

  // With the old values put back, the new text has to be the old text: that
  // is every comment, every space and every line where it was.
  let rebuilt = '';
  let from = 0;
  for (const c of found.changed) {
    rebuilt += after.slice(from, c.b.range[0]) + piece(before, c.a);
    from = c.b.range[1];
  }
  rebuilt += after.slice(from);
  if (rebuilt !== before) return no(`line ${firstDifference(before, rebuilt)} changes something that is not a value: a comment, the spacing or the layout`);

  const about = new Map();
  for (const c of found.changed) {
    const at = show(c.path);
    changes.push({ path: file, at, from: cut(piece(before, c.a)), to: cut(piece(after, c.b)) });
    if (!about.has(c.doc)) {
      const doc = now.docs[c.doc];
      const said = facts(doc);
      about.set(c.doc, { ...said, shared: whyShared(doc), knobs: said.workload ? knobsOf(said.root, said.workload) : [] });
    }
    const doc = about.get(c.doc);
    if (!doc.workload) {
      no(`${at}: ${doc.kind ? `a ${cut(doc.kind, 40)} of this group` : 'a document without a kind'} is not a workload ämtli changes on its own (Deployment, StatefulSet, DaemonSet, Job, CronJob)`);
      continue;
    }
    const knob = doc.knobs.find(k => k.node === c.b);
    if (!knob) {
      const fixed = whyFixed(doc.workload, at);
      no(fixed ? `${at}: ${fixed}` : `${at} is not a value ämtli may raise on its own`);
      continue;
    }
    const [old, fresh] = [written(before, c.a), written(after, c.b)];
    const why = doc.shared
      ?? knob.held
      ?? whyNotPlain(knob, fresh)
      ?? (old ? null : 'it was not written on one line')
      ?? whyNotARaise(knob, old.raw, fresh.raw)
      ?? whyAboveLimit(doc.knobs, knob, after);
    if (why) no(`${at}: ${why}`);
  }
}

/**
 * Rules on a fix: `files` are `{ path, before, after }`, the whole text of
 * each changed file as it was and as it would be (null for a file that is
 * not there). Answers `{ harmless, changes, reasons }`: every value that
 * differs as `{ path, at, from, to }`, and every reason the fix needs a
 * person. It is harmless only when there is no reason.
 */
export function judgeFix(files) {
  const changes = [];
  const reasons = [];
  for (const file of Array.isArray(files) ? files : []) judgeFile(file ?? {}, changes, reasons);
  if (!changes.length && !reasons.length) reasons.push('nothing changes');
  if (changes.length > MAX_VALUES) reasons.push(`${changes.length} values change, and a fix that needs no person changes at most ${MAX_VALUES}`);
  const told = reasons.length > MAX_REASONS ? [...reasons.slice(0, MAX_REASONS), `and ${reasons.length - MAX_REASONS} more`] : reasons;
  return { harmless: reasons.length === 0, changes, reasons: told };
}

/**
 * The documents of one file: for each its place, what it says it is, and
 * the values of the list it has, as `{ at, value, container, upTo }`.
 * `container` is the container's name and is left out for a value of the
 * pod or of the Job itself; `upTo` is the highest value a raise may carry
 * this one field to, or null. A plain Job has its deadline here and nothing
 * of its pod. A text that does not parse answers `error`.
 */
export function readDocuments(text) {
  const source = String(text ?? '');
  const parsed = parse(source);
  if (parsed.why) return { error: parsed.why, documents: [] };
  return {
    error: null,
    documents: parsed.docs.map((doc, index) => {
      const said = facts(doc);
      const knobs = said.workload ? knobsOf(said.root, said.workload) : [];
      const shared = whyShared(doc);
      return {
        index,
        kind: said.kind,
        name: said.name,
        namespace: said.namespace,
        knobs: knobs.map(knob => ({
          at: knob.at,
          value: cut(written(source, knob.node)?.raw ?? knob.node.value),
          ...(knob.container ? { container: knob.container.name } : {}),
          upTo: upTo(knob, knobs, source, shared),
        })),
      };
    }),
  };
}

const refuse = message => Object.assign(new Error(message), { status: 400 });

/**
 * Writes one new value into `text`: the value at `at` of the one document
 * that is `kind` `name` becomes `to`, in the quotes the old value had, and
 * every other byte stays. Throws, with the reason, when the document or the
 * value is not there (nothing is ever added), or when `to` is not a raise
 * the judge would let through. Returns the new text, what the value was,
 * and the field's short name.
 */
export function raiseValue(text, { kind, name, at, to } = {}) {
  const source = String(text ?? '');
  const parsed = parse(source);
  if (parsed.why) throw refuse(`the file does not parse: ${parsed.why}`);
  const called = `${cut(kind, 40)} ${cut(name, 80)}`;
  const docs = parsed.docs.filter(doc => {
    const said = facts(doc);
    return said.kind !== null && said.kind === kind && said.name !== null && said.name === name;
  });
  if (docs.length !== 1) throw refuse(docs.length ? `${docs.length} documents in the file are ${called}; ämtli changes one it can tell apart` : `no document in the file is ${called}`);
  const said = facts(docs[0]);
  if (!said.workload) throw refuse(`a ${cut(kind, 40)} of this group is not a workload ämtli raises values in (Deployment, StatefulSet, DaemonSet, Job, CronJob)`);
  if (typeof at !== 'string' || at.length > 200 || !AT.test(at)) throw refuse(`${quote(at)} is not a path as fixes_find lists it, like spec.template.spec.containers[0].resources.limits.memory`);
  const knobs = knobsOf(said.root, said.workload);
  const knob = knobs.find(k => k.at === at);
  if (!knob) {
    const fixed = whyFixed(said.workload, at);
    throw refuse(fixed ? `${at}: ${fixed}` : `${called} has no ${at}, or it is not a value ämtli may raise; nothing is added to a file`);
  }
  const token = written(source, knob.node);
  const why = whyShared(docs[0]) ?? knob.held ?? whyNotPlain(knob, token) ?? whyNotARaise(knob, token.raw, String(to ?? ''));
  if (why) throw refuse(`${at}: ${why}`);
  const [start, end] = knob.node.range;
  return { text: `${source.slice(0, start)}${token.quote}${to}${token.quote}${source.slice(end)}`, from: token.raw, to: String(to), field: knob.field };
}
