// Fixes to the cluster's manifests, for the chore that heals: read what is in
// git, propose a change as a pull request, and merge the few changes that
// need no person.
//
// The chore reads logs and events, and part of those is written by
// strangers. What it asks for is never trusted on its word, so there are two
// lanes, and neither depends on who is asking:
//
// - A fix as whole files (fixes_propose) becomes a pull request, and only in
//   the folders of FIXES_FOLDERS. A person reads it and merges it, unless the
//   judge calls the change harmless and its folder is one of
//   FIXES_FREE_FOLDERS as well: then it is merged like a raise, because the
//   diff is all that counts. No file is added, removed or renamed, and
//   nothing outside the manifests folder can be named.
// - A raise (fixes_raise) carries no text of the caller's into a file at
//   all: it names a value that is there and a higher number, and the server
//   writes that one token. fixes_merge then merges it without a person, and
//   only in the folders of FIXES_FREE_FOLDERS.
//
// What fixes_merge merges is decided by the diff and by nothing else. It
// reads the commit, its parent and the branch from git itself, and the judge
// (fix-judge.mjs) has to call the whole change harmless: a few listed
// numbers that go up, within bounds, and not one other byte. A pull request
// that anyone pushed more into, that touches another folder, or whose checks
// are not all green, is not merged here. A fix that did not help is taken
// back the same way (fixes_revert): the exact undoing of a harmless change is
// harmless too.
//
// The bounds hold whatever the caller does: a number of open fixes, a number
// of merges a day, and one fix per problem at a time. They are counted on
// GitHub before a pull request is opened or merged, so writes are taken one
// at a time. That holds within one process, and a gateway starts one process
// per session: the gateway of this server runs with GATEWAY_MAX_SESSIONS=1.
//
// The caller's words (the problem, the reason) are data. They stand in the
// pull request inside a fence, where GitHub shows them letter for letter,
// and in its title with every @ and # written so that nobody is mentioned
// and nothing is referenced. The commit message is written here alone:
// GitHub acts on what a commit says (it closes issues, skips the checks),
// and a commit on the branch stays for good.
//
// Everything is read through the Git Data API (commits, trees, blobs), so a
// symbolic link, a file mode or a renamed file cannot hide behind a summary.
// The command that serves this (bin/aemtli.mjs) asks the GitHub App for a
// token for this one repository alone: Contents and Pull requests to write,
// Checks and Commit statuses to read, and nothing else, so no Workflows and
// no Administration.

import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { MAX_VALUES, judgeFix, raiseValue, readDocuments, whyNotAManifest, yamlProblem } from './fix-judge.mjs';
import { CLEAN, SHA, githubCall, notGreen, readChecks, readPages } from './github.mjs';

/** Every branch of a fix begins with this; nothing else is ever merged here. */
export const PREFIX = 'aemtli-fix/';
// One name of a path: no slash, no "..", and nothing hidden behind a dot,
// which also keeps .github out of reach.
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const YAML_FILE = /\.ya?ml$/;
// A plain file, as git writes its mode: not a link, not a program.
const PLAIN = '100644';
// A manifest is a page, not a database.
const MAX_BYTES = 64 * 1024;
const MAX_FILES = 3;
const MAX_LISTED = 200;
const READ_AT_ONCE = 8;
const MAX_KEY = 200;
const MAX_PROBLEM = 300;
const MAX_WHY = 2000;
const MAX_TITLE = 120;
const PER_PAGE = 100;
const MAX_PAGES = 5;
const DAY = 24 * 60 * 60_000;
// How often, and how far apart, GitHub is asked again whether a pull request
// can be merged before "not yet" is believed.
const SETTLE_TRIES = 2;
const SETTLE_MS = 2000;
// The line under a fix that says which problem it is for. The key is
// base64url, so no text of a caller's can end the comment early.
const MARKER = /<!-- aemtli-fix (?:revert=([1-9][0-9]{0,8}) )?key=([A-Za-z0-9_-]+) -->/g;
const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const fail = (status, message) => Object.assign(new Error(message), { status });

/** `text` cut to `max` characters, never through the middle of one. */
const cutTo = (text, max) => [...text].slice(0, max).join('');

/**
 * Someone else's words as one plain line: no line break and no control or
 * invisible character, no @ that could call on someone, and no # that could
 * point at an issue.
 */
const plain = (text, max) => cutTo(String(text ?? '').toWellFormed().replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').replaceAll('@', '(at)').replaceAll('#', '(#)').trim(), max).trim();
/** What is echoed in a refusal: short, and on one line. */
const brief = text => plain(text, 80);
/** What GitHub or the judge said, as one sentence. */
const told = text => `${plain(text, 400).replace(/[.\s]+$/, '')}.`;
/** A kind or a name as it may stand in a commit message: letters, digits, dot, dash and underscore. */
const label = text => cutTo(String(text ?? '').replace(/[^A-Za-z0-9._-]/g, '_'), 63);
/** "a", "a and b", "a, b and c". */
const listed = names => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);

/** `text` in lines of at most `width`, broken at spaces. */
function wrap(text, width) {
  const lines = [''];
  for (const part of text.split(' ')) {
    if (lines.at(-1) && lines.at(-1).length + part.length + 1 > width) lines.push(part);
    else lines[lines.length - 1] += `${lines.at(-1) ? ' ' : ''}${part}`;
  }
  return lines.join('\n');
}

/**
 * `text` as a block GitHub shows letter for letter: nothing in it is
 * Markdown, a link, a picture or a mention. The fence is longer than any run
 * of tildes in the text, so the text cannot close it.
 */
function fenced(text) {
  const longest = Math.max(2, ...[...text.matchAll(/~+/g)].map(m => m[0].length));
  const fence = '~'.repeat(longest + 1);
  return `${fence}text\n${wrap(text, 100)}\n${fence}`;
}

/** The line under a fix, read back: the last one counts, which is the one the server wrote. */
function marker(body) {
  const last = [...String(body ?? '').matchAll(MARKER)].at(-1);
  if (!last) return null;
  return { key: Buffer.from(last[2], 'base64url').toString('utf8'), revertOf: last[1] ? Number(last[1]) : null };
}
const mark = (key, revertOf) => `<!-- aemtli-fix ${revertOf ? `revert=${revertOf} ` : ''}key=${Buffer.from(key).toString('base64url')} -->`;

/** A key as part of a branch name. */
const slug = key => key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '') || 'fix';

/** A comma-separated list of folder names from a setting. */
function folderList(value, setting) {
  const names = (Array.isArray(value) ? value : String(value ?? '').split(',')).map(s => String(s).trim()).filter(Boolean);
  for (const name of names) {
    if (!SEGMENT.test(name)) throw new Error(`${setting} lists "${name}", which is not a folder name: one plain name, without a slash or a leading dot`);
  }
  return [...new Set(names)].sort();
}

/** A whole number from a setting. */
function count(value, fallback, setting) {
  if (value === undefined || value === null || value === '') return fallback;
  if (!/^[0-9]{1,4}$/.test(String(value))) throw new Error(`${setting} must be a whole number`);
  return Number(value);
}

/**
 * `repo` is "owner/name", `path` the folder the manifests live in, `base`
 * the branch the cluster follows. `folders` are the folders under `path` a
 * fix may be proposed in, `freeFolders` those a value may be raised in and
 * merged without a person; both are lists or comma-separated, and empty
 * means none. `token` is a token or a function that resolves to one;
 * `now` and `pause` are the clock and the wait, for a test to replace.
 */
export function createFixes({ repo, path, base = 'main', folders, freeFolders, maxPerDay, maxOpen, token, api, fetchImpl, now = () => new Date(), pause = ms => new Promise(resolve => { setTimeout(resolve, ms); }), timeoutMs }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo ?? ''))) throw new Error('FIXES_REPO must be "owner/name"');
  const root = String(path ?? '').replace(/^\/+|\/+$/g, '');
  if (!root || !root.split('/').every(part => SEGMENT.test(part))) throw new Error('FIXES_PATH must name the folder the manifests live in, in plain names');
  if (!token) throw new Error('a token is needed to read and propose fixes');
  const proposeIn = folderList(folders, 'FIXES_FOLDERS');
  const freeIn = folderList(freeFolders, 'FIXES_FREE_FOLDERS');
  const readIn = [...new Set([...proposeIn, ...freeIn])].sort();
  const perDay = count(maxPerDay, 3, 'FIXES_MAX_PER_DAY');
  const openAtOnce = count(maxOpen, 3, 'FIXES_MAX_OPEN');

  const call = githubCall({ token: typeof token === 'function' ? token : () => token, api, fetchImpl, timeoutMs });
  const r = `/repos/${repo}`;
  const owner = repo.split('/')[0];

  // Writes are taken one at a time. Each counts what is open or merged on
  // GitHub before it opens or merges, and two at once would both find room
  // for one more.
  let last = Promise.resolve();
  const oneAtATime = work => {
    const turn = last.then(work);
    last = turn.catch(() => {});
    return turn;
  };
  // The merges this process made in the last day, so that a list GitHub has
  // not brought up to date yet still counts them.
  const mergedHere = [];
  const remember = (number, key, at) => {
    const since = now().getTime() - DAY;
    const kept = mergedHere.filter(fix => fix.at > since && fix.number !== number);
    mergedHere.splice(0, mergedHere.length, ...kept, ...(at > since ? [{ number, key, at }] : []));
  };
  const forget = number => {
    const kept = mergedHere.filter(fix => fix.number !== number);
    mergedHere.splice(0, mergedHere.length, ...kept);
  };
  const full = rel => `${root}/${rel}`;
  const short = whole => whole.slice(root.length + 1);
  const stamp = () => now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

  /** Whether `rel` is a manifest's path: its folder first, then plain names, a YAML file last. */
  const isManifest = rel => rel.length <= 300 && rel.split('/').length >= 2 && rel.split('/').every(part => SEGMENT.test(part)) && YAML_FILE.test(rel);

  /** A path under the manifests folder, with its folder; anything else is refused. */
  function checkPath(given) {
    const rel = String(given ?? '');
    if (typeof given !== 'string' || !isManifest(rel)) throw fail(400, `"${brief(rel)}" is not a manifest's path: a folder under ${root}, plain names, and .yaml or .yml at the end`);
    return { path: rel, folder: rel.split('/')[0] };
  }

  /** `name` if it is a folder of `allowed`; every other folder is refused by its name. */
  function checkFolder(name, allowed, what) {
    const folder = String(name ?? '');
    if (typeof name !== 'string' || !SEGMENT.test(folder)) throw fail(400, `"${brief(folder)}" is not a folder name`);
    if (!allowed.includes(folder)) throw fail(403, `${what} is not allowed in the folder "${folder}", only in ${allowed.length ? allowed.join(', ') : 'no folder at all'}`);
    return folder;
  }

  /** The one folder all of `items` are in. */
  function oneFolder(items) {
    const all = [...new Set(items.map(item => item.folder))];
    if (all.length !== 1) throw fail(400, `one fix stays in one folder, and this one names ${all.join(' and ')}`);
    return all[0];
  }

  /** A commit: its tree and its parents. */
  async function commitOf(sha) {
    const got = await call('GET', `${r}/git/commits/${sha}`);
    return { sha: got.sha, tree: got.tree.sha, parents: (got.parents ?? []).map(parent => parent.sha) };
  }

  /** The commit the cluster follows right now. */
  async function tip() {
    const ref = await call('GET', `${r}/git/ref/heads/${encodeURIComponent(base)}`);
    return commitOf(ref.object.sha);
  }

  /** Every file of a tree by its whole path: its mode, its kind, its blob and its size. */
  async function entriesOf(tree) {
    const got = await call('GET', `${r}/git/trees/${tree}?recursive=1`);
    // A listing that was cut short would make a file look as if it were not
    // there, and a change look smaller than it is.
    if (got.truncated) throw fail(409, `${repo} holds more files than GitHub lists at once; ämtli cannot read it whole`);
    return new Map((got.tree ?? []).filter(entry => entry.type !== 'tree').map(entry => [entry.path, { mode: entry.mode, type: entry.type, sha: entry.sha, size: entry.size ?? 0 }]));
  }

  const isPlain = entry => entry?.type === 'blob' && entry.mode === PLAIN;
  const same = (a, b) => a?.sha === b?.sha && a?.mode === b?.mode && a?.type === b?.type;

  /** The manifest at `rel` of a listing: a plain file that is there. */
  function fileAt(entries, rel) {
    const entry = entries.get(full(rel));
    if (!isPlain(entry)) throw fail(404, `no file ${rel} on ${base}; ämtli reads and changes plain files that are there, and adds none`);
    return entry;
  }

  /** The folder under the manifests folder that a whole path lies in, or null. */
  const folderOf = whole => (whole.startsWith(`${root}/`) && short(whole).includes('/') ? short(whole).split('/')[0] : null);

  /** A file's text, exactly as its bytes say. */
  async function textOf(entry, shown) {
    if (entry.size > MAX_BYTES) throw fail(400, `${shown} is ${entry.size} bytes, and ämtli reads at most ${MAX_BYTES}`);
    const got = await call('GET', `${r}/git/blobs/${entry.sha}`);
    const bytes = got?.encoding === 'base64' && typeof got.content === 'string' ? Buffer.from(got.content, 'base64') : null;
    if (!bytes || bytes.length > MAX_BYTES) throw fail(409, `${shown} cannot be read here`);
    try {
      return DECODER.decode(bytes);
    } catch {
      throw fail(409, `${shown} is not text`);
    }
  }

  /** The manifests of one folder, sub-folders included, by path. */
  function manifests(entries, folder) {
    const under = `${full(folder)}/`;
    return [...entries]
      .filter(([whole, entry]) => whole.startsWith(under) && isPlain(entry) && isManifest(short(whole)))
      .map(([whole, entry]) => ({ path: short(whole), ...entry }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  const isFix = pr => String(pr?.head?.ref ?? '').startsWith(PREFIX) && String(pr.head.repo?.full_name ?? '').toLowerCase() === repo.toLowerCase();

  /** The line under a pull request that makes it a fix of ämtli's; anything else is refused. */
  function fixOf(pr) {
    if (!isFix(pr)) throw fail(409, `#${pr.number} is not a fix of ämtli's: its branch does not begin with ${PREFIX}, or it comes from a fork`);
    const found = marker(pr.body);
    if (!found) throw fail(409, `#${pr.number} no longer carries the line ämtli writes under a fix, so it is not treated as one`);
    return found;
  }

  /** The fixes that are open, and whether every open pull request was looked at. */
  async function openFixes() {
    const got = await readPages(call, `${r}/pulls?state=open`);
    return {
      fixes: got.items.filter(isFix).map(pr => {
        const found = marker(pr.body);
        return { number: pr.number, title: pr.title, branch: pr.head.ref, url: pr.html_url, opened: pr.created_at, key: found?.key ?? null, revertOf: found?.revertOf ?? null };
      }),
      complete: got.complete,
    };
  }

  /** Refuses a new fix while one is open for the same problem, or too many are open at all. */
  async function room(key) {
    const { fixes, complete } = await openFixes();
    if (!complete) throw fail(409, `more than ${MAX_PAGES * PER_PAGE} pull requests are open in ${repo}; ämtli cannot count its fixes among them and opens none`);
    const twin = fixes.find(fix => fix.key === key);
    if (twin) throw fail(409, `#${twin.number} is already open for this problem (${brief(key)}); one fix at a time`);
    if (fixes.length >= openAtOnce) {
      throw fail(409, openAtOnce === 0
        ? 'FIXES_MAX_OPEN is 0, so no fix is opened'
        : `${fixes.length === 1 ? '1 fix is' : `${fixes.length} fixes are`} open already (${fixes.map(fix => `#${fix.number}`).join(', ')}), and FIXES_MAX_OPEN is ${openAtOnce}; one has to be merged or closed before another is opened`);
    }
  }

  /** The caller's words for a fix, as plain lines; a fix without them is refused. */
  function words({ key, problem, why }) {
    // The key is compared with what an earlier fix carries, so it is kept as
    // it is, apart from what cannot be written down at all.
    const name = String(key ?? '').toWellFormed().trim();
    if (!name || name.length > MAX_KEY) throw fail(400, `a fix needs a key: the name of the problem, the same each time it is found, at most ${MAX_KEY} characters`);
    const said = { key: name, problem: plain(problem, MAX_PROBLEM), why: plain(why, MAX_WHY) };
    if (!said.problem) throw fail(400, 'say what the problem is; it becomes the title of the pull request');
    if (!said.why) throw fail(400, 'say why the change is wanted; it goes into the pull request');
    return said;
  }

  /** What the judge says of a change in `folder`, and whether ämtli may merge it on its own. */
  function rule(pairs, folder) {
    const judged = judgeFix(pairs);
    const free = judged.harmless && freeIn.includes(folder);
    const reasons = judged.harmless && !free
      ? [`the folder ${folder} is not one where ämtli merges on its own (${freeIn.length ? freeIn.join(', ') : 'there is none'})`]
      : judged.reasons;
    return { harmless: judged.harmless, free, changes: judged.changes, reasons };
  }

  /**
   * The part of a pull request that says what changes and what happens
   * next. Values are named only for a harmless change, where each is a
   * number; what the judge says of any other change may quote a file, so it
   * goes into a fence.
   */
  function outcome(verdict, paths, back) {
    const values = verdict.harmless
      ? verdict.changes.map(c => `- \`${c.path}\`: \`${c.at}\` ${back ? 'back ' : ''}from \`${c.from}\` to \`${c.to}\``)
      : paths.map(rel => `- \`${rel}\`${back ? ', back to what it was' : ''}`);
    const next = verdict.free
      ? `ämtli merges this itself once every check on it is green. ${back ? 'It is the exact undoing of a change that was harmless' : 'It changes only numbers from its short list, each within its bounds'}, in a folder where ämtli may do that alone.`
      : `This waits for a person to merge it. ämtli merges on its own only a change it can show to be harmless, in a folder it was given for that. What stands against it here:\n\n${fenced(verdict.reasons.slice(0, 3).join('; '))}`;
    return `What changes:\n\n${values.join('\n')}\n\n${next}`;
  }

  /** What a fix changes, a line for each value of a harmless change and for each file of any other. */
  const changeLines = (verdict, paths) => (verdict.harmless ? verdict.changes.map(c => `${c.path}: ${c.at} ${c.from} -> ${c.to}`) : paths);

  /**
   * One commit on a branch of its own, and the pull request for it. The
   * branch is taken back if GitHub refused the pull request.
   */
  async function publish({ onto, changed, branch, title, message, body, verdict }) {
    const tree = await call('POST', `${r}/git/trees`, { base_tree: onto.tree, tree: changed.map(file => ({ path: file.path, mode: PLAIN, type: 'blob', sha: file.sha })) });
    const commit = await call('POST', `${r}/git/commits`, { message, tree: tree.sha, parents: [onto.sha] });
    await call('POST', `${r}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
    try {
      const pull = await call('POST', `${r}/pulls`, { title, head: branch, base, body });
      return { number: pull.number, url: pull.html_url, branch, sha: commit.sha, verdict };
    } catch (err) {
      // GitHub may have opened the pull request and its answer been lost on
      // the way: a timeout, a gateway in between that gave up. Then the branch
      // is its head, and deleting the branch would close it. So unless GitHub
      // said no, the open pull requests are asked, and without an answer the
      // branch stays: a branch nobody looks at is the lesser harm.
      const refused = err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;
      if (!refused) {
        const opened = await call('GET', `${r}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`).catch(() => null);
        const pull = Array.isArray(opened) ? opened.find(one => one?.head?.ref === branch && one.head.sha === commit.sha) : undefined;
        if (pull) return { number: pull.number, url: pull.html_url, branch, sha: commit.sha, verdict };
        throw err;
      }
      // A branch without a pull request is a branch nobody will look at.
      // Taking it back is best effort: the reason to tell is the one that
      // failed.
      await call('DELETE', `${r}/git/refs/heads/${encodeURIComponent(branch)}`).catch(() => {});
      throw err;
    }
  }

  /**
   * Opens the pull request for a fix whose files are read and whose new
   * texts are known. `subject` is the first line of the commit, which like
   * the rest of its message holds nothing of the caller's.
   */
  async function openPull({ onto, said, pairs, folder, title, subject }) {
    const verdict = rule(pairs, folder);
    const changed = [];
    for (const pair of pairs) {
      const blob = await call('POST', `${r}/git/blobs`, { content: Buffer.from(pair.after).toString('base64'), encoding: 'base64' });
      changed.push({ path: full(pair.path), sha: blob.sha });
    }
    const paths = pairs.map(pair => pair.path);
    // Two keys can make the same slug ("api timeout", "api-timeout"), and a
    // branch has to be new: a short hash of the key keeps them apart.
    const branch = `${PREFIX}${slug(said.key)}-${createHash('sha256').update(said.key).digest('hex').slice(0, 8)}-${stamp()}`;
    const where = `ämtli proposes this for a problem it found in the cluster. What the problem is, and why this should help, is in the pull request of the branch ${branch}.`;
    return publish({
      onto,
      changed,
      branch,
      title: cutTo(title, MAX_TITLE),
      message: `${cutTo(subject, MAX_TITLE)}\n\n${wrap(where, 72)}\n\n${changeLines(verdict, paths).join('\n')}`,
      body: [
        'ämtli found a problem in the cluster and proposes this change for it.',
        `The problem, as ämtli puts it:\n\n${fenced(said.problem)}`,
        `Why this change should help. This is ämtli's own reasoning, and no person has checked it:\n\n${fenced(said.why)}`,
        outcome(verdict, paths, false),
        mark(said.key, null),
      ].join('\n\n'),
      verdict,
    });
  }

  /**
   * What one pull request changes, read from git itself: its one commit, that
   * commit's parent, and every path whose entry is not the same in both.
   */
  async function changeOf(pr) {
    if (pr.commits !== 1) return { why: `#${pr.number} has ${pr.commits} commits, and a fix is one.` };
    const head = await commitOf(pr.head.sha);
    if (head.parents.length !== 1) return { why: `the commit of #${pr.number} has ${head.parents.length} parents, and a fix has one.` };
    const parent = await commitOf(head.parents[0]);
    const before = await entriesOf(parent.tree);
    const after = await entriesOf(head.tree);
    const files = [...new Set([...before.keys(), ...after.keys()])].sort()
      .filter(whole => !same(before.get(whole), after.get(whole)))
      .map(whole => ({ path: whole, before: before.get(whole), after: after.get(whole) }));
    return { parent, files };
  }

  /**
   * The texts of a change, each file before and after, for the judge. A
   * change that is more than a few plain files rewritten has `why` instead.
   */
  async function textsOf(change) {
    if (!change.files.length) return { why: 'it changes nothing.' };
    if (change.files.length > MAX_FILES) return { why: `it changes ${change.files.length} files, and a fix that needs no person changes at most ${MAX_FILES}.` };
    const odd = change.files.find(file => !isPlain(file.before) || !isPlain(file.after));
    if (odd) {
      const what = !odd.before ? `it adds ${brief(odd.path)}` : !odd.after ? `it removes ${brief(odd.path)}` : `${brief(odd.path)} is a link or a program, or becomes one`;
      return { why: `${what}, and a fix only rewrites plain files that are there.` };
    }
    const pairs = [];
    for (const file of change.files) {
      try {
        pairs.push({ path: short(file.path), before: await textOf(file.before, short(file.path)), after: await textOf(file.after, short(file.path)) });
      } catch (err) {
        if (err.status !== 400 && err.status !== 409) throw err;
        return { why: `${err.message}.` };
      }
    }
    return { pairs };
  }

  /** Why a change is not harmless, in a sentence, or null. */
  async function whyNotHarmless(change) {
    const read = await textsOf(change);
    if (read.why) return read.why;
    const judged = judgeFix(read.pairs);
    return judged.harmless ? null : told(judged.reasons.slice(0, 2).join('; '));
  }

  /**
   * Why a change is not the exact undoing of the harmless fix `number`, or
   * null: every file back to what it was before that fix, from exactly what
   * that fix wrote, and nothing else.
   */
  async function whyNotItsUndoing(change, number) {
    const fix = await call('GET', `${r}/pulls/${number}`).catch(err => {
      if (err.status === 404) return null;
      throw err;
    });
    if (!fix || !isFix(fix) || !fix.merged_at || marker(fix.body)?.revertOf !== null) return `it says it takes back #${number}, which is not a merged fix of ämtli's.`;
    const undone = await changeOf(fix);
    if (undone.why) return undone.why;
    const exact = undone.files.length === change.files.length
      && undone.files.every((file, i) => file.path === change.files[i].path && same(file.before, change.files[i].after) && same(file.after, change.files[i].before));
    if (!exact) return `it is not the exact undoing of #${number}: a file differs from what it was before that fix.`;
    const why = await whyNotHarmless(undone);
    return why ? `#${number}, which it takes back, was not harmless itself: ${why}` : null;
  }

  /** Why no more fixes are merged without a person for now, or null. */
  async function whyNotToday(key) {
    const since = now().getTime() - DAY;
    const merged = [];
    for (let page = 1; ; page += 1) {
      const got = (await call('GET', `${r}/pulls?state=closed&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${page}`)) ?? [];
      for (const pr of got) {
        if (!isFix(pr) || !pr.merged_at || Date.parse(pr.merged_at) <= since) continue;
        // Every merged fix counts, one that took another back as well: what a
        // pull request says it is stands in its text, and text can be edited.
        merged.push({ number: pr.number, key: marker(pr.body)?.key ?? null });
      }
      if (got.length < PER_PAGE || Date.parse(got.at(-1).updated_at) <= since) break;
      if (page === MAX_PAGES) return `more pull requests were closed in the last 24 hours than ämtli reads (${MAX_PAGES * PER_PAGE}), so it cannot count its fixes among them.`;
    }
    for (const fix of mergedHere) {
      if (fix.at > since && !merged.some(one => one.number === fix.number)) merged.push({ number: fix.number, key: fix.key });
    }
    const twin = merged.find(fix => fix.key === key);
    if (twin) return `#${twin.number} was merged for the same problem less than 24 hours ago; a second fix for it waits for a person.`;
    if (perDay === 0) return 'FIXES_MAX_PER_DAY is 0, so ämtli merges no fix on its own.';
    if (merged.length >= perDay) return `${merged.length === 1 ? '1 fix was' : `${merged.length} fixes were`} merged in the last 24 hours (${merged.map(fix => `#${fix.number}`).join(', ')}), and FIXES_MAX_PER_DAY is ${perDay}.`;
    return null;
  }

  const pullNumber = number => {
    if (!Number.isInteger(number) || number < 1) throw fail(400, `"${brief(number)}" is not a pull request number`);
    return number;
  };

  const fixes = {
    /** The two lists of folders, as they were set. */
    folders: () => ({ propose: proposeIn, free: freeIn }),

    /** The manifests of one folder. */
    async files({ folder } = {}) {
      const name = checkFolder(folder, readIn, 'reading');
      const listed = manifests(await entriesOf((await tip()).tree), name);
      return { folder: name, files: listed.slice(0, MAX_LISTED).map(file => ({ path: file.path, bytes: file.size })), complete: listed.length <= MAX_LISTED };
    },

    /** One manifest as it stands on the branch the cluster follows. */
    async read({ path: given } = {}) {
      const { path: rel, folder } = checkPath(given);
      checkFolder(folder, readIn, 'reading');
      const entry = fileAt(await entriesOf((await tip()).tree), rel);
      return { path: rel, sha: entry.sha, text: await textOf(entry, rel) };
    },

    /**
     * Every document of a folder that is `kind` `name`, with the values of
     * the judge's list it has. A file that cannot be read or does not parse
     * is skipped and named.
     */
    async find({ folder, kind, name } = {}) {
      const where = checkFolder(folder, readIn, 'reading');
      for (const [what, value] of [['kind', kind], ['name', name]]) {
        if (typeof value !== 'string' || !value || value.length > 253) throw fail(400, `say the ${what} of the document to find`);
      }
      const listed = manifests(await entriesOf((await tip()).tree), where);
      const some = listed.slice(0, MAX_LISTED);
      const found = [];
      const skipped = [];
      for (let i = 0; i < some.length; i += READ_AT_ONCE) {
        await Promise.all(some.slice(i, i + READ_AT_ONCE).map(async file => {
          let read;
          let size = 0;
          try {
            const text = await textOf(file, file.path);
            size = Buffer.byteLength(text);
            read = readDocuments(text);
            if (read.error) read.error = `it does not parse: ${read.error}`;
          } catch (err) {
            if (err.status !== 400 && err.status !== 409) throw err;
            read = { error: err.message };
          }
          if (read.error) {
            skipped.push({ path: file.path, why: read.error });
            return;
          }
          const docs = read.documents.filter(doc => doc.kind === kind && doc.name === name);
          // A raise names its document by kind and name, in a file the judge
          // rules on, in a free folder. What fixes_raise would refuse is not
          // offered.
          const held = (freeIn.includes(where) ? null : `${where} is not one of FIXES_FREE_FOLDERS, where values are raised`)
            ?? whyNotAManifest(file.path)
            ?? (docs.length > 1 ? `the file holds ${docs.length} documents that are ${brief(kind)} ${brief(name)}, and a raise tells them apart by kind and name alone` : null);
          // Nor is a raise whose longer number would take the file past the
          // size ämtli reads.
          const fits = knob => knob.upTo === null || size - Buffer.byteLength(String(knob.value)) + Buffer.byteLength(String(knob.upTo)) <= MAX_BYTES;
          found.push(...docs.map(doc => (held
            ? { path: file.path, ...doc, knobs: doc.knobs.map(knob => ({ ...knob, upTo: null })), held }
            : { path: file.path, ...doc, knobs: doc.knobs.map(knob => (fits(knob) ? knob : { ...knob, upTo: null })) })));
        }));
      }
      const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.index - b.index);
      return { found: found.sort(byPath), skipped: skipped.sort(byPath), complete: listed.length <= MAX_LISTED };
    },

    /** The fixes that are open, so nothing is proposed twice. */
    open: openFixes,

    /**
     * Opens a pull request that gives 1 to 3 manifests of one folder a whole
     * new text. It is merged by a person, unless the judge calls the change
     * harmless and the folder is a free one.
     */
    async propose({ key, problem, why, files } = {}) {
      const said = words({ key, problem, why });
      if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) throw fail(400, `a fix changes 1 to ${MAX_FILES} files`);
      const wanted = files.map(file => ({ ...checkPath(file?.path), text: file?.text }));
      const folder = checkFolder(oneFolder(wanted), proposeIn, 'proposing a fix');
      if (new Set(wanted.map(file => file.path)).size !== wanted.length) throw fail(400, 'a file is named twice');
      for (const file of wanted) {
        if (typeof file.text !== 'string' || !file.text.isWellFormed()) throw fail(400, `${file.path} needs its whole new text`);
        const bytes = Buffer.byteLength(file.text);
        if (bytes > MAX_BYTES) throw fail(400, `${file.path} would be ${bytes} bytes, and a manifest here is at most ${MAX_BYTES}`);
        const bad = yamlProblem(file.text);
        if (bad) throw fail(400, `${file.path} would not parse as YAML: ${bad}`);
      }
      await room(said.key);
      const onto = await tip();
      const entries = await entriesOf(onto.tree);
      const pairs = [];
      for (const file of wanted) {
        const before = await textOf(fileAt(entries, file.path), file.path);
        if (before === file.text) throw fail(409, `${file.path} already reads exactly like this; nothing to propose`);
        pairs.push({ path: file.path, before, after: file.text });
      }
      const more = wanted.length > 1 ? ` and ${wanted.length - 1} more` : '';
      return openPull({ onto, said, pairs, folder, title: `Fix: ${said.problem}`, subject: `Fix ${wanted[0].path}${more}` });
    },

    /**
     * Opens a pull request that raises 1 to 4 values that are there, each
     * named by its file, its document and its place. No text of the caller's
     * reaches a file: the server writes each new number where the old one
     * stood, and opens nothing unless the judge calls the result harmless.
     */
    async raise({ key, problem, why, changes } = {}) {
      const said = words({ key, problem, why });
      if (!Array.isArray(changes) || changes.length < 1 || changes.length > MAX_VALUES) throw fail(400, `a raise changes 1 to ${MAX_VALUES} values`);
      const wanted = changes.map(change => {
        // A number is taken the way it is written: 10 is "10".
        const to = typeof change?.to === 'number' && Number.isFinite(change.to) ? String(change.to) : change?.to;
        for (const value of [change?.kind, change?.name, change?.at, to]) {
          if (typeof value !== 'string' || !value) throw fail(400, 'each change says path, kind, name, at and to, as text');
        }
        return { ...checkPath(change.path), kind: change.kind, name: change.name, at: change.at, to };
      });
      const folder = checkFolder(oneFolder(wanted), freeIn, 'raising a value');
      const paths = [...new Set(wanted.map(change => change.path))];
      if (paths.length > MAX_FILES) throw fail(400, `a raise changes values in at most ${MAX_FILES} files`);
      if (new Set(wanted.map(change => JSON.stringify([change.path, change.kind, change.name, change.at]))).size !== wanted.length) throw fail(400, 'a value is raised twice');
      await room(said.key);
      const onto = await tip();
      const entries = await entriesOf(onto.tree);
      const pairs = [];
      for (const rel of paths) {
        const before = await textOf(fileAt(entries, rel), rel);
        let after = before;
        for (const change of wanted.filter(one => one.path === rel)) {
          try {
            const raised = raiseValue(after, change);
            after = raised.text;
            change.field = raised.field;
          } catch (err) {
            throw err.status === 400 ? fail(400, `${rel}: ${err.message}`) : err;
          }
        }
        // A longer number makes a longer file, and fixes_merge reads none
        // past the size a manifest may have here.
        const bytes = Buffer.byteLength(after);
        if (bytes > MAX_BYTES) throw fail(400, `${rel} would be ${bytes} bytes after the raise, and a manifest here is at most ${MAX_BYTES}`);
        pairs.push({ path: rel, before, after });
      }
      // The values were checked one by one. The judge sees the whole, and a
      // raise it would not let through is not opened: this is where a request
      // that would stand above its limit is caught, and a file the judge does
      // not rule on.
      const judged = judgeFix(pairs);
      if (!judged.harmless) throw fail(400, `the judge does not call the result harmless, so nothing is opened: ${judged.reasons.join('; ')}`);
      const [first] = wanted;
      const title = `Raise ${first.field} of ${label(first.kind)} ${label(first.name)}${wanted.length > 1 ? ` and ${wanted.length - 1} more` : ''}`;
      return openPull({ onto, said, pairs, folder, title, subject: title });
    },

    /**
     * Merges one fix by rebase, if its head is still `sha`, every check on it
     * is green, GitHub calls it clean, and the whole of what it changes is
     * harmless and lies in a free folder. Answers `{ merged: true, number,
     * sha }` with the commit the branch now ends in, or `{ merged: false,
     * why, detail }`. The first of these that holds is the one told: moved,
     * red (a check failed, which is said at once, or all are in and none
     * passed), pending (a check is still to come), not-clean,
     * not-free-folder, not-harmless, limit, and then moved, not-clean, red
     * or pending again for a pull request, a branch or a check that changed
     * while it was judged.
     * So not-free-folder, not-harmless and limit are only ever said of a pull
     * request whose checks are green.
     */
    async merge({ number, sha } = {}) {
      pullNumber(number);
      if (!SHA.test(String(sha ?? ''))) throw fail(400, `"${brief(sha)}" is not a full commit sha (40 hex characters)`);
      const where = `${r}/pulls/${number}`;
      let pr = await call('GET', where);
      if (!isFix(pr)) throw fail(409, `#${number} is not a fix of ämtli's: its branch does not begin with ${PREFIX}, or it comes from a fork`);
      if (pr.state !== 'open') {
        // A merge whose answer was lost is found here when it is asked for
        // again, and counted from now on.
        if (pr.merged_at) remember(number, marker(pr.body)?.key ?? null, Date.parse(pr.merged_at));
        throw fail(409, `#${number} is ${pr.merged_at ? 'merged' : 'closed'} already`);
      }
      // Open, so not merged: a merge that was held to be possible is not.
      forget(number);
      if (pr.base?.ref !== base) throw fail(409, `#${number} goes into ${brief(pr.base?.ref)}, not into ${base}`);
      const no = (why, detail) => ({ merged: false, why, detail });
      if (pr.head.sha !== sha) return no('moved', `#${number} moved: its head is ${pr.head.sha} now, and the merge was asked for ${sha}.`);

      // What the checks on the head say against a merge, or null.
      const checksRefuse = async () => {
        const checks = await readChecks(call, r, sha);
        // A check that failed is told at once: nothing that is still to come
        // turns it green, so the caller need not wait for the rest.
        if (checks.red.length) return no('red', told(notGreen({ ...checks, complete: true }, sha)));
        // While a check is still to come the answer is "pending", whatever
        // else is known: the caller asks again, and a person is only ever
        // asked about a pull request whose checks are green.
        if (!checks.complete || checks.pending.length || !checks.ran) return no('pending', told(notGreen(checks, sha)));
        // Every check is in and none failed. If none passed either, every one
        // was skipped: nothing tested the commit, and waiting does not change it.
        const untested = notGreen(checks, sha);
        return untested ? no('red', told(untested)) : null;
      };
      const refused = await checksRefuse();
      if (refused) return refused;

      // GitHub works out whether a pull request can be merged when it is
      // asked, and its answer trails the checks by a moment. So an answer
      // that is not "clean" is asked for again before it is believed.
      const clean = () => pr.mergeable === true && CLEAN.has(pr.mergeable_state);
      for (let again = 0; again < SETTLE_TRIES && !pr.draft && !clean(); again += 1) {
        await pause(SETTLE_MS);
        pr = await call('GET', where);
        if (pr.state !== 'open' || pr.head?.sha !== sha || pr.base?.ref !== base) return no('moved', `#${number} changed while GitHub was working out whether it can be merged.`);
      }
      if (pr.draft) return no('not-clean', `#${number} is a draft.`);
      if (!clean()) {
        return no('not-clean', pr.mergeable === true || pr.mergeable === false
          ? `GitHub does not call #${number} clean to merge: it says ${brief(pr.mergeable_state)}.`
          : `GitHub has not said yet whether #${number} can be merged; ask again in a minute.`);
      }
      const change = await changeOf(pr);
      if (change.why) return no('not-harmless', change.why);
      // A rebase lands the commit on what the branch is now. If a file of the
      // fix changed there since, what lands is not what was judged.
      const staleIn = async at => {
        if (at.sha === change.parent.sha) return null;
        const there = await entriesOf(at.tree);
        return change.files.find(file => !same(there.get(file.path), file.before)) ?? null;
      };
      const onto = await tip();
      const stale = await staleIn(onto);
      if (stale) return no('not-clean', `${base} changed ${brief(stale.path)} after #${number} was written, so the fix has to be written again.`);

      // The paths the tools take, and no others: a manifest in a free folder,
      // plain names all the way down, nothing hidden behind a dot.
      const outside = change.files.find(file => !freeIn.includes(folderOf(file.path)) || !isManifest(short(file.path)));
      if (outside) return no('not-free-folder', `#${number} changes ${brief(outside.path)}, and ämtli merges on its own only manifests under ${root} in ${freeIn.length ? freeIn.join(', ') : 'no folder at all'}, named in plain names and ending in .yaml or .yml.`);
      // A fix of ämtli's stays in one folder, as fixes_propose and fixes_raise
      // write it: one app is rolled out, not two at once.
      const touched = [...new Set(change.files.map(file => folderOf(file.path)))];
      if (touched.length > 1) return no('not-free-folder', `#${number} changes files in ${touched.length} folders (${touched.join(', ')}), and a fix stays in one.`);
      const found = marker(pr.body);
      if (!found) return no('not-harmless', `#${number} no longer carries the line ämtli writes under a fix, so ämtli does not rule on it.`);
      const harm = found.revertOf === null ? await whyNotHarmless(change) : await whyNotItsUndoing(change, found.revertOf);
      if (harm) return no('not-harmless', harm);
      // Taking a fix back is always possible: no count stops it, though it
      // counts for the fixes after it.
      const limit = found.revertOf === null ? await whyNotToday(found.key) : null;
      if (limit) return no('limit', limit);

      // GitHub's merge holds the head to `sha`, but not the branch the pull
      // request goes into, nor its text, nor what that branch holds, nor
      // every check. So the last look at all four comes just before the
      // merge, and what is left open is the moment between it and GitHub's
      // merge.
      pr = await call('GET', where);
      const still = marker(pr.body);
      if (pr.state !== 'open' || pr.head?.sha !== sha || pr.base?.ref !== base || still?.key !== found.key || still?.revertOf !== found.revertOf) {
        return no('moved', `#${number} changed while it was being judged.`);
      }
      const last = await tip();
      const late = last.sha === onto.sha ? null : await staleIn(last);
      if (late) return no('not-clean', `${base} changed ${brief(late.path)} while #${number} was being judged, so the fix has to be written again.`);
      // A check can fail, or run again, on the same commit while it is
      // judged. GitHub's merge holds only to the checks its rules require.
      const rechecked = await checksRefuse();
      if (rechecked) return rechecked;
      let done;
      try {
        done = await call('PUT', `${where}/merge`, { sha, merge_method: 'rebase' });
      } catch (err) {
        // GitHub looks once more when it merges: the head may have moved, or
        // a rule of the branch may stand against it.
        if (err.status === 409) return no('moved', `#${number} moved while it was being merged.`);
        if (err.status === 405) return no('not-clean', told(err.message));
        // The answer may have been lost while GitHub merged all the same, so
        // what happened is read back. Without an answer either, the merge is
        // counted as done until the pull request is seen open again.
        const after = await call('GET', where).catch(() => null);
        if (after?.merged && after.head?.sha === sha) done = { merged: true, sha: after.merge_commit_sha };
        else {
          if (!after) remember(number, found.key, now().getTime());
          throw err;
        }
      }
      if (!done?.merged) return no('not-clean', `GitHub did not merge #${number}: ${told(done?.message ?? 'it gave no reason')}`);
      remember(number, found.key, now().getTime());
      // The branch has done its work. Leaving it is harmless, so this is best effort.
      await call('DELETE', `${r}/git/refs/heads/${encodeURIComponent(pr.head.ref)}`).catch(() => {});
      return { merged: true, number, sha: done.sha };
    },

    /**
     * Opens a pull request that takes a merged fix back: every file it
     * changed goes back to what it was before, if the branch still holds what
     * the fix wrote.
     */
    async revert({ number } = {}) {
      pullNumber(number);
      const pr = await call('GET', `${r}/pulls/${number}`);
      const found = fixOf(pr);
      if (found.revertOf !== null) throw fail(409, `#${number} itself takes #${found.revertOf} back; a fix that is wanted again is written again`);
      if (pr.base?.ref !== base) throw fail(409, `#${number} went into ${brief(pr.base?.ref)}, not into ${base}`);
      if (!pr.merged_at) throw fail(409, `#${number} was not merged, so there is nothing to take back`);
      const change = await changeOf(pr);
      if (change.why) throw fail(409, `${change.why} ämtli cannot take it back; that is done by hand`);
      const tidy = change.files.length >= 1 && change.files.length <= MAX_FILES
        && change.files.every(file => isPlain(file.before) && isPlain(file.after) && folderOf(file.path) !== null && isManifest(short(file.path)))
        && new Set(change.files.map(file => folderOf(file.path))).size === 1;
      if (!tidy) throw fail(409, `#${number} did more than rewrite up to ${MAX_FILES} manifests of one folder under ${root}; it is taken back by hand`);
      const folder = checkFolder(folderOf(change.files[0].path), readIn, 'taking back a fix');

      const { fixes, complete } = await openFixes();
      if (!complete) throw fail(409, `more than ${MAX_PAGES * PER_PAGE} pull requests are open in ${repo}; ämtli cannot tell whether #${number} is being taken back already`);
      const twin = fixes.find(fix => fix.revertOf === number);
      if (twin) throw fail(409, `#${twin.number} already takes #${number} back`);

      const onto = await tip();
      const there = await entriesOf(onto.tree);
      const gone = change.files.find(file => !same(there.get(file.path), file.after));
      if (gone) throw fail(409, `${base} no longer holds what #${number} wrote to ${short(gone.path)}; it is taken back by hand`);

      // The undoing of a harmless change is harmless; of any other it is not.
      const read = await textsOf(change);
      const judged = read.pairs ? rule(read.pairs, folder) : { harmless: false, free: false, changes: [], reasons: [read.why] };
      const verdict = {
        harmless: judged.harmless,
        free: judged.free,
        changes: judged.changes.map(c => ({ path: c.path, at: c.at, from: c.to, to: c.from })),
        reasons: judged.harmless || !read.pairs ? judged.reasons : [`#${number} was not harmless itself: ${judged.reasons[0]}`],
      };
      const paths = change.files.map(file => short(file.path));
      const back = `ämtli takes back pull request #${number}. ${listed(paths)} ${paths.length > 1 ? 'go back to what they were' : 'goes back to what it was'} before it.`;
      return publish({
        onto,
        changed: change.files.map(file => ({ path: file.path, sha: file.before.sha })),
        branch: `${PREFIX}revert-${number}-${stamp()}`,
        title: `Revert "${plain(pr.title, MAX_TITLE - 9)}"`,
        message: `${cutTo(`Revert #${number}: ${paths[0]}${paths.length > 1 ? ` and ${paths.length - 1} more` : ''}`, MAX_TITLE)}\n\n${wrap(back, 72)}`,
        body: [
          `ämtli takes back #${number}. Every file that pull request changed goes back to what it was before it.`,
          outcome(verdict, paths, true),
          mark(found.key, number),
        ].join('\n\n'),
        verdict,
      });
    },
  };
  for (const name of ['propose', 'raise', 'merge', 'revert']) {
    const work = fixes[name];
    fixes[name] = args => oneAtATime(() => work(args));
  }
  return fixes;
}

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const text = description => ({ type: 'string', description });

/** The tools, for an MCP server. */
export function fixTools(fixes) {
  // Every tool but fixes_folders reads or writes GitHub, outside the server.
  const read = { readOnlyHint: true, openWorldHint: true };
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  const folder = text('A folder under the manifests folder, as fixes_folders names it, e.g. "podinfo".');
  const path = text('A manifest by its path under the manifests folder, e.g. "podinfo/deployment.yaml".');
  const words = {
    key: text('The name of the problem, the same every time it is found. One fix is open per key.'),
    problem: text('The problem, in one line. It becomes the title.'),
    why: text('Why this change should help, in a sentence or two. It goes into the pull request as ämtli\'s own reasoning, which no person has checked.'),
  };
  return [
    {
      name: 'fixes_folders',
      description: 'The folders this server works in: "propose" where a fix as whole files may be proposed, "free" where a value may be raised and merged without a person.',
      inputSchema: obj({}),
      // The two lists are the server's own settings: no call leaves it.
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: () => fixes.folders(),
    },
    {
      name: 'fixes_files',
      description: 'Lists the manifests (YAML, plain files) of one folder, sub-folders included.',
      inputSchema: obj({ folder }, ['folder']),
      annotations: read,
      run: a => fixes.files(a),
    },
    {
      name: 'fixes_read',
      description: 'Reads one manifest as it stands on the branch the cluster follows.',
      inputSchema: obj({ path }, ['path']),
      annotations: read,
      run: a => fixes.read(a),
    },
    {
      name: 'fixes_find',
      description: 'Finds the documents of one folder that are a given kind and name, each with the values that may be raised: where ("at"), what stands there ("value"), '
        + 'the container it belongs to, and how far fixes_raise would take it ("upTo", null if not at all). '
        + 'A document fixes_raise cannot change at all says why in "held".',
      inputSchema: obj({ folder, kind: text('e.g. "Deployment".'), name: text('The document\'s metadata.name.') }, ['folder', 'kind', 'name']),
      annotations: read,
      run: a => fixes.find(a),
    },
    {
      name: 'fixes_open',
      description: 'The fixes that are open as pull requests, each with the key of its problem.',
      inputSchema: obj({}),
      annotations: read,
      run: () => fixes.open(),
    },
    {
      name: 'fixes_propose',
      description: 'Proposes a fix as a pull request: the whole new text of 1 to 3 manifests of one folder, on a branch of its own. No file is added. '
        + 'A person merges it, unless the change turns out to be one fixes_merge may merge. For a number that only needs to go up, use fixes_raise.',
      inputSchema: obj({
        ...words,
        files: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_FILES,
          items: obj({ path, text: text('The complete new file, not a patch.') }, ['path', 'text']),
        },
      }, ['key', 'problem', 'why', 'files']),
      annotations: write,
      run: a => fixes.propose(a),
    },
    {
      name: 'fixes_raise',
      description: 'Raises 1 to 4 values that fixes_find listed, as a pull request: each goes up, to at most twice what it was and at most to its cap ("upTo"). '
        + 'Only the number is written; nothing is added to a file. fixes_merge merges the result once its checks are green.',
      inputSchema: obj({
        ...words,
        changes: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_VALUES,
          items: obj({
            path,
            kind: text('The document\'s kind, as fixes_find gave it.'),
            name: text('The document\'s name, as fixes_find gave it.'),
            at: text('The value\'s place, as fixes_find gave it, e.g. "spec.template.spec.containers[0].resources.limits.memory".'),
            to: text('The new value without quotes, e.g. "128Mi".'),
          }, ['path', 'kind', 'name', 'at', 'to']),
        },
      }, ['key', 'problem', 'why', 'changes']),
      annotations: write,
      run: a => fixes.raise(a),
    },
    {
      name: 'fixes_merge',
      description: 'Merges one fix, if its head is still the commit given, every check on it is green, and all it changes is harmless and in a free folder. '
        + 'Otherwise it answers why not, the first of these that holds: moved (the head is another commit, or the pull request changed while it was judged), '
        + 'red (a check failed), pending (a check is still to come), not-clean, not-free-folder, not-harmless, limit.',
      inputSchema: obj({
        number: { type: 'integer', minimum: 1 },
        sha: text('The head commit of the fix, in full, as fixes_propose, fixes_raise or fixes_revert answered it.'),
      }, ['number', 'sha']),
      // It changes what the branch holds and deletes the fix's branch: not
      // only additive, which is what destructiveHint: false would claim.
      annotations: { ...write, destructiveHint: true },
      run: a => fixes.merge(a),
    },
    {
      name: 'fixes_revert',
      description: 'Takes a merged fix back, as a pull request: every file it changed goes back to what it was before. fixes_merge merges that too, if the fix was a harmless one. '
        + 'It is opened however many fixes are open: taking a change back is always possible.',
      inputSchema: obj({ number: { type: 'integer', minimum: 1 } }, ['number']),
      annotations: write,
      run: a => fixes.revert(a),
    },
  ];
}
