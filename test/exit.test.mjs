import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exitCodeFor, exitCodeForError, EXIT_OK, EXIT_USAGE, EXIT_RUN_FAILED, EXIT_NOT_RECORDED, EXIT_STOPPED } from '../src/run/exit.mjs';
import { runJob } from '../src/run/job.mjs';
import { runRecipe } from '../src/run/runner.mjs';

const BIN = fileURLToPath(new URL('../bin/aemtli.mjs', import.meta.url));
const FAKE_GOOSE = fileURLToPath(new URL('./fixtures/fake-goose.mjs', import.meta.url));

/** A recipes directory with the given files, and a data directory next to it. */
function dirs(files) {
  const root = mkdtempSync(join(tmpdir(), 'aemtli-exit-'));
  const recipesDir = join(root, 'recipes');
  mkdirSync(recipesDir);
  for (const [name, source] of Object.entries(files)) writeFileSync(join(recipesDir, name), source);
  return { root, recipesDir, dataDir: join(root, 'data') };
}

/** Runs the command as a pod would; resolves with its exit code, the signal that ended it and its log lines. */
function aemtli(args, env, { killWhen } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let sent = false;
    child.stdout.on('data', chunk => {
      out += chunk;
      if (killWhen && !sent && killWhen.test(out)) {
        sent = true;
        child.kill('SIGTERM');
      }
    });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, err, lines: out.split('\n').filter(Boolean).map(line => JSON.parse(line)) }));
  });
}

/** The one run a recipe has on disk, as its run.json. */
function onlyRun(dataDir, recipe) {
  const [id, ...more] = readdirSync(join(dataDir, 'runs', recipe)).filter(name => name !== 'state.json');
  assert.equal(more.length, 0);
  return JSON.parse(readFileSync(join(dataDir, 'runs', recipe, id, 'run.json'), 'utf8'));
}

test('an exit code says whether a second pod would help', () => {
  assert.deepEqual([EXIT_OK, EXIT_USAGE, EXIT_RUN_FAILED, EXIT_NOT_RECORDED, EXIT_STOPPED], [0, 2, 70, 75, 143]);
  assert.equal(exitCodeFor({ status: 'succeeded' }), 0);
  assert.equal(exitCodeFor({ status: 'degraded' }), 0, 'a run with a hole in it did its work');
  assert.equal(exitCodeFor({ status: 'failed' }), 70);
  assert.equal(exitCodeFor({ status: 'cancelled' }), 143);
  assert.equal(exitCodeFor({ status: 'running' }), 70, 'a run that never ended is not one that went well');
  assert.equal(exitCodeFor(undefined), 70);

  assert.equal(exitCodeForError(new Error('no job file /recipes/x.mjs')), 2);
  assert.equal(exitCodeForError(Object.assign(new Error('EROFS: read-only file system, mkdir'), { code: 'EROFS', syscall: 'mkdir' })), 75);
  assert.equal(exitCodeForError(Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' })), 75);
  assert.equal(exitCodeForError(Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' })), 2, 'not the volume');
  assert.equal(exitCodeForError(undefined), 2);
});

test('the README says of each exit code what the example policy does with it', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  const readme = read('../README.md');
  const rows = [...readme.matchAll(/^\| (\d+) \| .* \| (yes|no) \|$/gm)].map(([, code, again]) => [Number(code), again]);
  assert.deepEqual(rows.map(([code]) => code), [0, 1, 2, 70, 75, 143]);
  // The codes after which no second pod is worth it are the ones the policy
  // fails the Job on. 0 is no failure.
  const final = rows.filter(([code, again]) => code !== 0 && again === 'no').map(([code]) => code);
  const failed = text => JSON.parse(/operator: In\n\s+values: (\[[\d, ]+\])/.exec(text)[1]);
  assert.deepEqual(failed(readme), final);
  for (const file of ['cronjob-hello.yaml', 'cronjob-release-watch.yaml']) assert.deepEqual(failed(read(`../deploy/kubernetes/example/${file}`)), final, file);
});

test('a job that is told to stop is recorded as cancelled, and what it saved stands', async () => {
  const { recipesDir, dataDir } = dirs({ 'slow.mjs': `export default async function (ctx) {
  ctx.state.done = ['first letter'];
  ctx.saveState();
  ctx.log('waiting');
  ctx.params.started();
  await new Promise(resolve => setTimeout(resolve, 60_000).unref());
  return 'never';
}
` });
  const controller = new AbortController();
  const lines = [];
  const record = await runJob({ name: 'slow', recipesDir, dataDir, env: {}, anthropic: null, signal: controller.signal, podLog: (message, fields) => lines.push([message, fields.level]), params: { started: () => controller.abort() } });
  assert.deepEqual([record.status, record.error], ['cancelled', 'stopped before it finished']);
  assert.ok(record.finishedAt);
  assert.deepEqual(onlyRun(dataDir, 'slow').status, 'cancelled', 'not left at running for the next run to close');
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, 'runs', 'slow', 'state.json'), 'utf8')), { done: ['first letter'] });
  assert.match(readFileSync(join(dataDir, 'runs', 'slow', record.id, 'run.log'), 'utf8'), /waiting\n.*stopped before it finished: the pod was told to end\n$/s);
  assert.deepEqual(lines, [['started', undefined], ['stopped before it finished', 'warn']]);

  // Told before it began: the same, and the job is not begun.
  const gone = new AbortController();
  gone.abort();
  let began = 0;
  const second = await runJob({ name: 'slow', recipesDir, dataDir, env: {}, anthropic: null, signal: gone.signal, params: { started: () => { began += 1; } } });
  assert.deepEqual([second.status, second.error, began], ['cancelled', 'stopped before it finished', 0]);
});

test('a recipe that is told to stop before goose started does not have it do its work', async () => {
  const { root, recipesDir, dataDir } = dirs({ 'hello.yaml': 'title: Hello\nprompt: hi\n' });
  const gone = new AbortController();
  gone.abort();
  const record = await runRecipe({ recipe: 'hello', recipesDir, dataDir, goose: FAKE_GOOSE, env: { PATH: process.env.PATH, FAKE_GOOSE_ARGS: join(root, 'args') }, signal: gone.signal });
  assert.deepEqual([record.status, record.error], ['cancelled', 'stopped before it finished']);
  assert.ok(!existsSync(join(root, 'args')), 'goose was ended before it read its arguments');
});

test('old runs that cannot be put away do not fail the run that was just written down', { skip: process.getuid?.() === 0 && 'root can remove them' }, async t => {
  const { root, recipesDir, dataDir } = dirs({ 'fine.mjs': 'export default async () => "ok";\n', 'hello.yaml': 'title: Hello\nprompt: hi\n' });
  const env = { RECIPES_DIR: recipesDir, DATA_DIR: dataDir, AEMTLI_KEEP_RUNS: '1', GOOSE_BIN: FAKE_GOOSE, FAKE_GOOSE_ARGS: join(root, 'args') };
  for (const [command, recipe] of [['job', 'fine'], ['run', 'hello']]) {
    // An older run in a directory that cannot be listed, and so not emptied.
    const old = join(dataDir, 'runs', recipe, '20200101T000000Z-0000');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 'run.log'), 'an old run\n');
    chmodSync(old, 0o000);
    t.after(() => chmodSync(old, 0o700));
    const ended = await aemtli([command, recipe], env);
    assert.equal(ended.code, 0, `${command}: not 75, or a second pod would do the work again`);
    assert.deepEqual(ended.lines.filter(line => line.level === 'warn').map(line => [line.message, line.error.code]), [['old runs were not put away', 'EACCES']]);
    assert.equal(ended.lines.at(-1).status, 'succeeded');
    assert.ok(existsSync(old), 'and it is still there for the next run to try');
  }
});

test('the command ends with 0 for a run that did its work, 70 for one that failed and said so, 2 when nothing could run', async () => {
  const { recipesDir, dataDir } = dirs({
    'fine.mjs': 'export default async () => "ok";\n',
    'holes.mjs': 'export default async ctx => { ctx.problem("one feed was down"); return "most of it"; };\n',
    'broken.mjs': 'export default async () => { throw new Error("the feed is gone"); };\n',
  });
  const env = { RECIPES_DIR: recipesDir, DATA_DIR: dataDir, AEMTLI_TRIGGER: 'schedule' };
  const fine = await aemtli(['job', 'fine'], env);
  assert.deepEqual([fine.code, fine.lines.at(-1).status, fine.lines.at(-1).level], [0, 'succeeded', 'info']);
  assert.equal((await aemtli(['job', 'holes'], env)).code, 0, 'degraded is not a failed pod');
  const broken = await aemtli(['job', 'broken'], env);
  assert.equal(broken.code, 70);
  assert.deepEqual([onlyRun(dataDir, 'broken').status, onlyRun(dataDir, 'broken').error], ['failed', 'the feed is gone'], 'the record says why');
  assert.deepEqual([broken.lines.at(-1).status, broken.lines.at(-1).level], ['failed', 'error']);
  const missing = await aemtli(['job', 'nowhere'], env);
  assert.equal(missing.code, 2);
  assert.match(missing.lines[0].message, /^no job file /);
  assert.ok(!existsSync(join(dataDir, 'runs', 'nowhere')), 'nothing ran, nothing is recorded');
  assert.equal((await aemtli(['job', 'fine'], { ...env, MCP_GATEWAYS: '{not json' })).code, 2);
});

test('the command ends with 75 when the run cannot be written down, so that another pod tries', async () => {
  const { root, recipesDir } = dirs({ 'fine.mjs': 'export default async () => "ok";\n', 'hello.yaml': 'title: Hello\nprompt: hi\n' });
  // A file where the data directory should be: what a volume that is gone
  // or read-only looks like to the runner.
  writeFileSync(join(root, 'data'), 'not a directory');
  const env = { RECIPES_DIR: recipesDir, DATA_DIR: join(root, 'data') };
  const job = await aemtli(['job', 'fine'], env);
  assert.equal(job.code, 75);
  assert.deepEqual([job.lines.at(-1).level, job.lines.at(-1).code], ['error', 'ENOTDIR']);
  const recipe = await aemtli(['run', 'hello'], { ...env, GOOSE_BIN: FAKE_GOOSE });
  assert.equal(recipe.code, 75);
  assert.equal((await aemtli(['run', 'nowhere'], { ...env, GOOSE_BIN: FAKE_GOOSE })).code, 2, 'a recipe that does not exist is not the volume\'s fault');
});

test('the command ends with 143 when its pod is told to stop, and the run says it was stopped', async () => {
  const { recipesDir, dataDir } = dirs({ 'slow.mjs': 'export default async () => { await new Promise(resolve => setTimeout(resolve, 60_000)); return "never"; };\n' });
  const stopped = await aemtli(['job', 'slow'], { RECIPES_DIR: recipesDir, DATA_DIR: dataDir }, { killWhen: /"message":"started"/ });
  assert.deepEqual([stopped.code, stopped.signal], [143, null], 'an exit of its own, not a death by the signal');
  assert.equal(onlyRun(dataDir, 'slow').status, 'cancelled');
  assert.deepEqual(stopped.lines.map(l => l.message.replace(/ \S+Z-\w+:/, ' <run>:')), ['started', 'stopped before it finished', 'slow <run>: cancelled, 0 tokens']);
});
