// A chore whose slot passed without a run is started once more, on the same
// day and as soon as the cluster can take it. A slot of an earlier day stays
// missed, and the dashboard says so.
//
// Only a run that never began is made up for. One that began has a directory
// on the runs volume, made before anything else, and may have done part of
// its work; it is on the dashboard with its reason and is left alone. What
// cannot be told apart is left alone too.
//
// The web pod does this and not a CronJob: a CronJob of its own would miss
// its slots under the same conditions as the chores it looks after.
import { nextRun, runsBetween, partsIn, wallClock } from './cron.mjs';
import { LABEL_RECIPE, LABEL_TRIGGER, CATCH_UP, jobRunning } from './k8s.mjs';
import { newestRunAt } from '../store/runs.mjs';

export const ANNOTATION_CATCH_UP = 'aemtli.sapn.ch/catch-up';
// The next slot is this close: it does the work.
const SOON_MS = 30 * 60_000;
// More slots than this in a day, and a missed one is not worth a thought.
const SLOT_CAP = 100;

const isCatchUp = job => job.metadata.labels?.[LABEL_TRIGGER] === CATCH_UP;
const createdAt = job => Date.parse(job.metadata.creationTimestamp);

/**
 * Which try for `slot` a Job was, off its name (k8s.mjs), 0 for any other.
 * Counting the Jobs is not enough: a CronJob may keep only the last failed one.
 */
const tryOf = (job, slot) => Number(job.metadata.name?.match(new RegExp(`-late-${slot.getTime() / 60_000}-(\\d+)$`))?.[1] ?? 0);

/** Whether Kubernetes gave up on a Job because its time ran out. */
const outOfTime = job => (job.status?.conditions ?? []).some(c => c.type === 'Failed' && c.status === 'True' && c.reason === 'DeadlineExceeded');

/** The start and the end of the day that holds `now` in `timeZone`. */
function dayOf(now, timeZone) {
  const { year, month, day } = partsIn(now, timeZone);
  return { start: wallClock(timeZone, year, month, day), end: wallClock(timeZone, year, month, day + 1) };
}

/**
 * The slot of today that `cron` should make up for now, as { slot, tries },
 * or null. It is always the last slot that passed: one run does the work of
 * all the slots missed before it. `jobs` are the namespace's Jobs, `newestRun`
 * the time the chore last began a run (null for never), `tries` how many
 * Jobs already waited for this slot in vain.
 */
export function missedSlot(cron, jobs, newestRun, now) {
  const { schedule, suspend, timeZone = 'UTC', startingDeadlineSeconds, jobTemplate } = cron.spec;
  if (suspend || cron.metadata.annotations?.[ANNOTATION_CATCH_UP] === 'false') return null;
  const at = now.getTime();
  const day = dayOf(now, timeZone);
  // The Job's own deadline ends it at the latest, so one started now is over
  // before midnight. Without a deadline nothing would hold it to today.
  const lasts = jobTemplate.spec.activeDeadlineSeconds;
  if (!lasts || at + lasts * 1000 > day.end.getTime()) return null;

  const slots = runsBetween(schedule, day.start, new Date(at + 1), timeZone, SLOT_CAP);
  if (!slots.length || slots.length >= SLOT_CAP) return null;
  const slot = slots.at(-1);
  const t = slot.getTime();
  // Not a slot from before the chore existed.
  if (t < Date.parse(cron.metadata.creationTimestamp)) return null;
  const following = nextRun(schedule, now, timeZone);
  if (following && following.getTime() - at <= SOON_MS) return null;
  // Whatever started it: a run since the slot did the slot's work.
  if (newestRun !== null && newestRun >= t) return null;

  const mine = jobs.filter(j => (j.metadata.ownerReferences ?? []).some(r => r.kind === 'CronJob' && r.uid === cron.metadata.uid));
  if (mine.some(jobRunning)) return null;
  const since = mine.filter(j => createdAt(j) >= t);
  // Each of them waited for a node until its time ran out. A Job that ended
  // in any other way had a pod, whatever that pod left behind.
  if (since.length) return since.every(outOfTime) ? { slot, tries: Math.max(since.length, ...since.map(j => tryOf(j, slot))) } : null;
  // The controller made a Job for this slot and it is gone: nobody knows how
  // it ended.
  if (Date.parse(cron.status?.lastScheduleTime ?? '') >= t) return null;
  // No Job was made yet. Until the starting deadline has passed the
  // controller still makes one itself, and without a deadline it always does.
  if (startingDeadlineSeconds === undefined || at <= t + startingDeadlineSeconds * 1000) return null;
  return { slot, tries: 0 };
}

/**
 * Looks for missed slots every `intervalMs`. One Job at a time: after an
 * outage many chores are due at once, and a small cluster that has just come
 * back should not get them all together. `look()` is one round.
 */
export function createCatchUp({ k8s, dataDir, log = console.log, now = () => new Date(), intervalMs = 5 * 60_000 }) {
  // The slots a Job was started for. Should that Job be cleared away before
  // the next look, nothing else would say that there was one.
  const started = new Map();
  let timer = null;
  let looking = false;

  async function look() {
    const [crons, jobs] = await Promise.all([k8s.listCronJobs(), k8s.listJobs()]);
    if (jobs.some(j => isCatchUp(j) && jobRunning(j))) return null;
    const at = now();
    const due = [];
    for (const cron of crons) {
      const recipe = cron.metadata.labels?.[LABEL_RECIPE] ?? cron.metadata.name;
      try {
        const missed = missedSlot(cron, jobs, newestRunAt(dataDir, recipe), at);
        if (!missed) continue;
        const before = started.get(cron.metadata.uid);
        if (missed.tries === 0 && before === missed.slot.getTime()) continue;
        due.push({ cron, recipe, ...missed });
      } catch (err) {
        // One chore that cannot be judged does not hold up the others.
        log(`${recipe}: no telling whether it missed a run: ${err.message}`, { level: 'warn', recipe });
      }
    }
    // Who waited in vain goes to the back, so one chore no node takes does
    // not keep the others from their turn.
    const [first] = due.sort((a, b) => a.tries - b.tries || a.slot - b.slot);
    if (!first) return null;
    const { cron, recipe, slot, tries } = first;
    const job = await k8s.catchUp(cron.metadata.name, slot, tries + 1);
    started.set(cron.metadata.uid, slot.getTime());
    log(`${recipe} did not run at ${slot.toISOString()}: started as job ${job.metadata?.name}`, { recipe, job: job.metadata?.name });
    return job;
  }

  /** One round that never throws and never overlaps the one before. */
  async function round() {
    if (looking) return;
    looking = true;
    try {
      await look();
    } catch (err) {
      log(`looking for missed runs: ${err.message}`, { level: 'warn', error: err });
    } finally {
      looking = false;
    }
  }

  return {
    look,
    start() {
      timer ??= setInterval(round, intervalMs);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}
