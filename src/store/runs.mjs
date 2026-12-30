// Where runs are kept: one directory per run under the shared data volume.
//
//   <data>/runs/<recipe>/<run id>/run.json   status, times, tokens, error
//                                 result.md  the last answer of the model
//                                 run.log    goose's stderr
//
// Run ids sort by time, so "newest first" is a reverse name sort and needs
// no index. Everything that turns a name from a URL into a path goes through
// the two patterns below first.
import { mkdirSync, readdirSync, writeFileSync, renameSync, rmSync, lstatSync, openSync, fstatSync, readSync, closeSync, constants } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const RECIPE_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
export const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{4}$/;
// A file a job keeps with its run: a plain name, and one of a few types the
// UI hands out as a download and never shows inline.
export const ATTACHMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}(\.[A-Za-z0-9]{1,8})?$/;
export const ATTACHMENT_TYPES = new Set(['application/xml', 'text/csv', 'text/plain', 'application/pdf', 'application/json']);

/** A new, sortable run id for the moment `date`: 20261011T081300Z-1a2b. */
export function newRunId(date = new Date()) {
  const stamp = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `${stamp}-${randomBytes(2).toString('hex')}`;
}

/** The directory of one run; throws on a name or id that could leave the tree. */
export function runDir(dataDir, recipe, id) {
  if (!RECIPE_NAME.test(recipe)) throw new Error(`not a recipe name: ${recipe}`);
  if (!RUN_ID.test(id)) throw new Error(`not a run id: ${id}`);
  return join(dataDir, 'runs', recipe, id);
}

/**
 * Writes a JSON file in one step, so a reader never sees half of it. It is
 * laid out for a person to read unless `compact` is set, which is for a
 * value whose shape a stranger chooses: laid out, each level of nesting adds
 * two spaces to every line below it.
 */
export function writeJsonAtomic(path, value, { compact = false } = {}) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${compact ? JSON.stringify(value) : JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

/** Creates the directory for a new run and returns its path. */
export function createRunDir(dataDir, recipe, id) {
  const dir = runDir(dataDir, recipe, id);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// The web UI reads what runs wrote, and a run is an agent that may have been
// talked into planting something: a symlink to the UI's own token, a FIFO
// that blocks a synchronous read forever, a log of a few gigabytes. So run
// files are read through this, never with a plain readFileSync.
const LIMITS = { 'run.json': 64 * 1024, 'result.md': 1024 * 1024, 'run.log': 256 * 1024 };

/** Whether `path` is a real directory, not a symlink to one. */
function realDir(path) {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Reads at most `max` bytes of a regular file without following a symlink or
 * blocking on a FIFO; with `tail`, the last `max` bytes; with `raw`, as bytes
 * rather than text. Null if it is not a regular file or cannot be read.
 */
function readCapped(path, max, tail = false, raw = false) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const length = Math.min(st.size, max);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, tail ? st.size - length : 0);
    return raw ? buffer : buffer.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The run's directory if both it and its recipe directory are real directories. */
function checkedRunDir(dataDir, recipe, id) {
  const dir = runDir(dataDir, recipe, id);
  return realDir(join(dataDir, 'runs', recipe)) && realDir(dir) ? dir : null;
}

/** Reads run.json of one run, or null when it does not exist or is unreadable. */
export function readRun(dataDir, recipe, id) {
  try {
    const dir = checkedRunDir(dataDir, recipe, id);
    const text = dir && readCapped(join(dir, 'run.json'), LIMITS['run.json']);
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/**
 * Reads one file of a run ('result.md', or the tail of 'run.log'); empty
 * string if it is missing or not a regular file.
 */
export function readRunFile(dataDir, recipe, id, file) {
  if (!['result.md', 'run.log'].includes(file)) throw new Error(`not a run file: ${file}`);
  const dir = checkedRunDir(dataDir, recipe, id);
  return (dir && readCapped(join(dir, file), LIMITS[file], file === 'run.log')) ?? '';
}

/**
 * A file a job kept with its run, as { bytes, type }: only one that run.json
 * lists with an allowed type, and only a regular file in the run's files
 * directory. Null otherwise.
 */
export function readRunAttachment(dataDir, recipe, id, name) {
  if (!ATTACHMENT_NAME.test(String(name))) return null;
  const entry = readRun(dataDir, recipe, id)?.files?.find(f => f.name === name);
  if (!entry || !ATTACHMENT_TYPES.has(entry.type)) return null;
  const dir = checkedRunDir(dataDir, recipe, id);
  if (!dir || !realDir(join(dir, 'files'))) return null;
  const bytes = readCapped(join(dir, 'files', name), 10 * 1024 * 1024, false, true);
  return bytes ? { bytes, type: entry.type } : null;
}

/** Run ids of a recipe, newest first. */
function runIds(dataDir, recipe) {
  if (!RECIPE_NAME.test(recipe)) return [];
  try {
    return readdirSync(join(dataDir, 'runs', recipe)).filter(id => RUN_ID.test(id)).sort().reverse();
  } catch {
    return [];
  }
}

/**
 * When the newest run of a recipe began, in milliseconds, or null if none
 * did. Read off the directory's name, so a run whose record is broken counts.
 * Throws when the runs cannot be read, also when there is no runs directory
 * at all: it is the volume's mount point, so without it nobody knows what ran.
 */
export function newestRunAt(dataDir, recipe) {
  if (!RECIPE_NAME.test(recipe)) throw new Error(`not a recipe name: ${recipe}`);
  if (!readdirSync(join(dataDir, 'runs')).includes(recipe)) return null;
  const newest = readdirSync(join(dataDir, 'runs', recipe)).filter(id => RUN_ID.test(id)).sort().at(-1);
  if (!newest) return null;
  const [, y, mo, d, h, mi, s] = newest.match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/).map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s);
}

/** The newest `limit` runs of a recipe, each as its run.json. */
export function listRuns(dataDir, recipe, limit = 20) {
  return runIds(dataDir, recipe)
    .slice(0, limit)
    .map(id => readRun(dataDir, recipe, id))
    .filter(Boolean);
}

// What a run that died without a word says on its page.
export const STALE_RUN = 'it stopped without recording its end: its pod was most likely killed (out of memory, evicted, a node restart)';

/**
 * Marks the runs of a recipe that still say "running" as failed; returns how
 * many. A new run calls it as it starts. Runs of one recipe do not overlap
 * (the CronJobs forbid it, and the UI refuses a second start), so a run that
 * still says "running" then is one whose pod died before it could write its
 * end: out of memory, evicted, a node restart. Should one still be alive
 * after all, its own last write puts its real status back.
 */
export function closeStaleRuns(dataDir, recipe) {
  let closed = 0;
  for (const id of runIds(dataDir, recipe)) {
    const run = readRun(dataDir, recipe, id);
    const dir = run?.status === 'running' && checkedRunDir(dataDir, recipe, id);
    if (!dir) continue;
    Object.assign(run, { status: 'failed', error: STALE_RUN });
    writeJsonAtomic(join(dir, 'run.json'), run);
    closed += 1;
  }
  return closed;
}

/** Deletes all but the newest `keep` runs of a recipe; returns how many went. */
export function pruneRuns(dataDir, recipe, keep) {
  // slice(NaN) is everything: a bad count must never delete every run.
  if (!Number.isInteger(keep) || keep < 1) return 0;
  const old = runIds(dataDir, recipe).slice(keep);
  for (const id of old) rmSync(runDir(dataDir, recipe, id), { recursive: true, force: true });
  return old.length;
}
