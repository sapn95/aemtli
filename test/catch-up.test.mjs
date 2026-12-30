import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { missedSlot, createCatchUp } from '../src/web/catch-up.mjs';
import { createRunDir } from '../src/store/runs.mjs';

// A Wednesday in Zurich, an hour ahead of UTC: the 08:05 slot is 07:05Z.
const at = hm => new Date(`2026-12-30T${hm}:00Z`);
const SLOT = at('07:05');
const LATE = SLOT.getTime() / 60_000;

/** A daily chore at 08:05 whose controller made the Job of today's slot; null leaves a field out. */
function chore({ name = 'dates', schedule = '5 8 * * *', suspend, last = '07:05', starting = 3600, lasts = 1800, created = '2026-10-01T00:00:00Z', annotations, timeZone = 'Europe/Zurich' } = {}) {
  return {
    metadata: { name: `aemtli-${name}`, uid: `uid-${name}`, creationTimestamp: created, labels: { 'aemtli.sapn.ch/recipe': name }, annotations },
    spec: { schedule, timeZone: timeZone ?? undefined, suspend, startingDeadlineSeconds: starting ?? undefined, jobTemplate: { spec: { activeDeadlineSeconds: lasts ?? undefined } } },
    status: last ? { lastScheduleTime: at(last).toISOString() } : {},
  };
}

/** A Job of that chore: `reason` is why it failed, null while it runs, 'done' when it succeeded. */
function job({ of = 'dates', created = '07:05', reason = 'DeadlineExceeded', name = 'aemtli-dates-1', trigger = 'schedule' } = {}) {
  const conditions = reason === null ? [] : reason === 'done' ? [{ type: 'Complete', status: 'True' }] : [{ type: 'Failed', status: 'True', reason }];
  return {
    metadata: { name, creationTimestamp: at(created).toISOString(), labels: { 'aemtli.sapn.ch/trigger': trigger }, ownerReferences: [{ kind: 'CronJob', uid: `uid-${of}` }] },
    status: { conditions },
  };
}

const missed = (cron, jobs, now, newestRun = null) => missedSlot(cron, jobs, newestRun, at(now));

test('a slot whose Job never found a node is made up for on the same day', () => {
  assert.deepEqual(missed(chore(), [job()], '07:36'), { slot: SLOT, tries: 1 });
  assert.deepEqual(missed(chore(), [job()], '22:30'), { slot: SLOT, tries: 1 }, '23:30, the last moment the deadline allows');
  assert.equal(missed(chore(), [job()], '22:31'), null, 'its deadline could pass midnight');
  assert.equal(missed(chore({ lasts: null }), [job()], '07:36'), null, 'nothing would hold it to today');
  assert.equal(missedSlot(chore(), [job()], null, new Date('2026-12-31T06:00:00Z')), null, 'yesterday\'s slot stays missed');
  assert.equal(missed(chore({ timeZone: null, schedule: '5 7 * * *' }), [job()], '22:45').tries, 1, 'the day is the one of the CronJob\'s zone');
});

test('a run since the slot settles it, one before does not', () => {
  assert.equal(missed(chore(), [job()], '07:36', SLOT.getTime()), null);
  assert.equal(missed(chore(), [job()], '09:00', at('08:00').getTime()), null, 'by hand, too');
  assert.equal(missed(chore(), [job()], '07:36', at('07:04').getTime()).tries, 1);
});

test('what may have run, or still may, is left alone', () => {
  assert.equal(missed(chore(), [job({ reason: null })], '07:20'), null, 'still waiting');
  assert.equal(missed(chore(), [job(), job({ created: '06:00', reason: null })], '07:36'), null, 'an older Job is still going');
  for (const reason of ['PodFailurePolicy', 'BackoffLimitExceeded', 'done']) assert.equal(missed(chore(), [job({ reason })], '07:36'), null, reason);
  assert.equal(missed(chore(), [job(), job({ created: '07:36', reason: 'PodFailurePolicy' })], '08:00'), null, 'one of two had a pod');
  assert.equal(missed(chore(), [], '09:00'), null, 'its Job is gone, and nobody knows how it ended');
  assert.equal(missed(chore(), [job({ of: 'other' })], '09:00'), null, 'another chore\'s Job says nothing');
});

test('a slot the controller made no Job for waits for the starting deadline', () => {
  assert.equal(missed(chore({ last: '06:00' }), [], '08:05'), null, 'the controller may still make it');
  assert.deepEqual(missed(chore({ last: '06:00' }), [], '08:06'), { slot: SLOT, tries: 0 });
  assert.deepEqual(missed(chore({ last: null }), [job({ created: '06:00' })], '08:06'), { slot: SLOT, tries: 0 }, 'never scheduled at all');
  assert.equal(missed(chore({ last: '06:00', starting: null }), [], '12:00'), null, 'without a deadline the controller always does');
});

test('only the last slot counts, and not when the next one is near', () => {
  const often = { schedule: '10 7,12,17 * * *' };
  assert.deepEqual(missed(chore({ ...often, last: '11:10' }), [job({ created: '06:10' }), job({ created: '11:10' })], '11:41'), { slot: at('11:10'), tries: 1 });
  assert.equal(missed(chore({ ...often, last: '11:10' }), [job({ created: '11:10' })], '15:39').tries, 1);
  assert.equal(missed(chore({ ...often, last: '11:10' }), [job({ created: '11:10' })], '15:40'), null, 'the 17:10 run does the work');
  assert.equal(missed(chore({ schedule: '*/10 * * * *', last: '07:30' }), [job({ created: '07:30' })], '07:36'), null);
});

test('a paused chore, a new one, one that opted out and one with no slot today are left alone', () => {
  assert.equal(missed(chore({ suspend: true }), [job()], '07:36'), null);
  assert.equal(missed(chore({ created: '2026-12-30T07:06:00Z', last: null }), [], '09:00'), null);
  assert.equal(missed(chore({ annotations: { 'aemtli.sapn.ch/catch-up': 'false' } }), [job()], '07:36'), null);
  assert.equal(missed(chore({ schedule: '5 8 * * 1' }), [job()], '07:36'), null);
  assert.equal(missed(chore({ last: null }), [], '06:00'), null, 'not due yet');
});

/** A catch-up over made-up CronJobs and Jobs and a real runs directory. */
function setup(crons, jobs, { now = '07:36' } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'aemtli-late-'));
  mkdirSync(join(dataDir, 'runs'));
  const world = { crons, jobs, now: at(now), asked: [], lines: [], dataDir };
  const k8s = {
    async listCronJobs() { return world.crons; },
    async listJobs() { if (world.down) throw new Error('api down'); return world.jobs; },
    async catchUp(name, slot, n) {
      if (world.refuse) throw new Error('refused');
      world.asked.push([name, slot.toISOString(), n]);
      return { metadata: { name: `${name}-late` } };
    },
  };
  world.catchUp = createCatchUp({ k8s, dataDir, log: l => world.lines.push(l), now: () => world.now, intervalMs: 5 });
  return world;
}

test('one Job at a time, the earliest slot first, and who waited in vain last', async () => {
  const w = setup(
    [chore({ name: 'later', schedule: '20 8 * * *', last: '07:20' }), chore()],
    [job({ of: 'later', created: '07:20' }), job()],
    { now: '07:55' },
  );
  await w.catchUp.look();
  assert.deepEqual(w.asked, [['aemtli-dates', SLOT.toISOString(), 2]]);
  assert.match(w.lines[0], /^dates did not run at 2026-12-30T07:05:00.000Z: started as job aemtli-dates-late$/);

  const late = { created: '07:55', name: `aemtli-dates-late-${LATE}-2`, trigger: 'catch-up' };
  w.jobs = [w.jobs[0], job({ ...late, reason: null })];
  await w.catchUp.look();
  assert.equal(w.asked.length, 1, 'the first is still going');

  // The CronJob keeps one failed Job: the count comes off its name.
  w.jobs = [w.jobs[0], job(late)];
  w.now = at('08:30');
  await w.catchUp.look();
  assert.equal(w.asked[1][0], 'aemtli-later');
  w.crons = [chore()];
  await w.catchUp.look();
  assert.deepEqual(w.asked[2], ['aemtli-dates', SLOT.toISOString(), 3]);
});

test('a run on the volume settles the slot, and a volume that cannot be read starts nothing', async () => {
  const w = setup([chore()], [job()]);
  // No run.json: the pod died right after it began.
  createRunDir(w.dataDir, 'dates', '20261230T073100Z-ab12');
  await w.catchUp.look();
  assert.deepEqual(w.asked, []);
  rmSync(join(w.dataDir, 'runs'), { recursive: true });
  await w.catchUp.look();
  assert.deepEqual(w.asked, []);
  assert.match(w.lines[0], /^dates: no telling whether it missed a run: ENOENT/);
});

test('a slot without a Job is started once, also when that Job is cleared away', async () => {
  const w = setup([chore({ last: '06:00' })], [], { now: '09:00' });
  w.refuse = true;
  await assert.rejects(w.catchUp.look(), /refused/);
  w.refuse = false;
  await w.catchUp.look();
  await w.catchUp.look();
  assert.deepEqual(w.asked, [['aemtli-dates', SLOT.toISOString(), 1]]);
});

test('it looks again and again, says what went wrong, and stops', async () => {
  const w = setup([chore()], [job()]);
  w.down = true;
  w.catchUp.start();
  const until = async done => {
    const end = Date.now() + 5000;
    while (!done()) {
      assert.ok(Date.now() < end, `still not after five seconds: ${done}`);
      await new Promise(r => { setTimeout(r, 5); });
    }
  };
  try {
    await until(() => w.lines.includes('looking for missed runs: api down'));
    w.down = false;
    await until(() => w.asked.length > 0);
  } finally {
    w.catchUp.stop();
  }
  const { length } = w.asked;
  await new Promise(r => { setTimeout(r, 40); });
  assert.equal(w.asked.length, length);
});
