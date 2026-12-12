import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFixes, fixTools, PREFIX } from '../src/mcp/fixes.mjs';
import { serveStdio } from '../src/mcp/stdio.mjs';
import { APP_TOKEN, fakeGitHub } from './fixtures/fake-github.mjs';

const BIN = fileURLToPath(new URL('../bin/aemtli.mjs', import.meta.url));

/** The branch of a fix: the key in letters as `slugged` says, a short hash of the key, and the second. */
const branchOf = (slugged, key, at = '20261102T100000Z') => `${PREFIX}${slugged}-${createHash('sha256').update(key).digest('hex').slice(0, 8)}-${at}`;
const REPO = 'example/gitops';

const deployment = name => `# ${name}, an example workload
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  namespace: demo
spec:
  replicas: 1
  template:
    spec:
      terminationGracePeriodSeconds: 30
      containers:
        - name: app
          image: example.com/${name}:6
          resources:
            limits:
              memory: 64Mi   # was enough once
              cpu: "1"
            requests:
              memory: 48Mi
              cpu: 100m
          livenessProbe:
            timeoutSeconds: 1
            failureThreshold: 3
`;
const DEPLOY = deployment('podinfo');
const SERVICE = `apiVersion: v1
kind: Service
metadata:
  name: podinfo
spec:
  ports:
    - port: 9898
`;
const CRON = `apiVersion: batch/v1
kind: CronJob
metadata:
  name: backup
spec:
  schedule: "15 6 * * *"
  startingDeadlineSeconds: 300
  jobTemplate:
    spec:
      activeDeadlineSeconds: 1800
      template:
        spec:
          restartPolicy: Never
          containers:
            - name: backup
              image: example.com/backup:1
              resources:
                limits:
                  memory: 256Mi
`;
const KUSTOMIZATION = 'resources:\n  - deployment.yaml\n  - service.yaml\n';
const POD = 'spec.template.spec';
const APP = `${POD}.containers[0]`;
const LIMIT = `${APP}.resources.limits.memory`;
const FILE = 'podinfo/deployment.yaml';
const RAISED = DEPLOY.replace('memory: 64Mi ', 'memory: 128Mi ');

// podinfo is in both lists, backup only where a fix may be proposed, media
// only where a value may be raised and merged, and vault in neither.
const FILES = {
  'README.md': '# gitops\n',
  '.github/workflows/ci.yml': 'name: ci\non: [pull_request]\n',
  'apps/top.yaml': 'kind: List\n',
  'apps/podinfo/deployment.yaml': DEPLOY,
  'apps/podinfo/service.yaml': SERVICE,
  'apps/podinfo/kustomization.yaml': KUSTOMIZATION,
  'apps/podinfo/jobs/cleanup.yaml': CRON.replace('name: backup', 'name: cleanup'),
  'apps/podinfo/notes.txt': 'not a manifest\n',
  'apps/backup/cronjob.yaml': CRON,
  'apps/media/deployment.yaml': deployment('media'),
  'apps/vault/deployment.yaml': deployment('vault'),
};

/** A repository on a fake GitHub, the server on it, and a clock both follow. */
function setup({ files = {}, ...options } = {}) {
  const clock = { now: new Date('2026-11-02T10:00:00Z') };
  const github = fakeGitHub({ repo: REPO, files: { ...FILES, ...files }, now: () => clock.now });
  const pauses = [];
  const fixes = createFixes({
    repo: REPO,
    path: 'apps',
    folders: 'podinfo, backup',
    freeFolders: 'podinfo,media',
    token: 'ghs-secret',
    fetchImpl: github.fetchImpl,
    now: () => clock.now,
    pause: async ms => { pauses.push(ms); },
    ...options,
  });
  return { github, fixes, pauses, main: github.branches.get('main'), later: hours => { clock.now = new Date(clock.now.getTime() + hours * 3_600_000); } };
}

const WORDS = { key: 'podinfo/oom', problem: 'podinfo is killed for memory', why: 'The container app was OOMKilled three times within the hour.' };
const change = (more = {}) => ({ path: FILE, kind: 'Deployment', name: 'podinfo', at: LIMIT, to: '128Mi', ...more });
const raiseOne = (fixes, more = {}) => fixes.raise({ ...WORDS, changes: [change()], ...more });
const proposeOne = (fixes, more = {}) => fixes.propose({ ...WORDS, key: 'podinfo/replicas', files: [{ path: FILE, text: DEPLOY.replace('replicas: 1', 'replicas: 2') }], ...more });
// The line the server writes under a fix, spelled out here a second time: the
// tests compare whole descriptions with it. It is put together from parts
// because a key next to a run of base64 reads like a credential to a secret
// scanner.
const mark = (key, revert) => `<!-- aemtli-fix ${revert ? `revert=${revert} ` : ''}key=${Buffer.from(key).toString('base64url')} -->`;

/** A fix that was not made through the server: a branch, one commit, a pull request, and a green check. */
function handFix(github, changes, { head = `${PREFIX}by-hand`, key = 'by/hand', revert = null, body, green = true, ...more } = {}) {
  const sha = github.write(head, changes);
  const pr = github.open({ head, title: 'Fix: by hand', body: body ?? `Some words.\n\n${mark(key, revert)}`, ...more });
  if (green) github.check(sha);
  return { number: pr.number, sha, branch: head };
}

async function refused(promise, status, why) {
  await assert.rejects(promise, err => {
    assert.equal(err.status, status, err.message);
    assert.match(err.message, why);
    return true;
  });
}

/** The answer of a merge that did not happen: why, and a sentence a person can read. */
function notMerged(result, why, detail) {
  assert.deepEqual(Object.keys(result), ['merged', 'why', 'detail']);
  assert.equal(result.merged, false);
  assert.equal(result.why, why, result.detail);
  assert.match(result.detail, detail);
  assert.match(result.detail, /^[^\n]+\.$/, 'one line that ends as a sentence');
}

// A block as the server fences it: tildes, "text", the words, and the same tildes again.
const FENCE = /^(~{3,})text\n([\s\S]*?)\n\1$/gm;
/** The fenced blocks of a pull request's body: how long each fence is, and what stands in it. */
const fences = body => [...body.matchAll(FENCE)].map(m => ({ fence: m[1].length, text: m[2] }));

const writes = (github, from = 0) => github.calls(from).filter(call => !call.startsWith('GET '));
/** Nothing was merged: the branch stands where it stood, and GitHub was not asked to merge. */
function untouched({ github, main }) {
  assert.equal(github.branches.get('main'), main, 'main did not move');
  assert.deepEqual(writes(github).filter(call => call.startsWith('PUT ')), []);
}

test('what the server is told at the start: wrong settings stop it there', () => {
  const make = more => createFixes({ repo: REPO, path: 'apps', token: 't', ...more });
  assert.throws(() => make({ repo: 'gitops' }), /FIXES_REPO must be "owner\/name"/);
  assert.throws(() => make({ repo: 'a/b/c' }), /FIXES_REPO/);
  assert.throws(() => make({ repo: undefined }), /FIXES_REPO/);
  for (const path of ['', '/', undefined, '..', 'apps/../..', '.github', 'apps/.hidden', 'apps//x', 'a b']) assert.throws(() => make({ path }), /FIXES_PATH must name the folder/, String(path));
  assert.throws(() => make({ token: '' }), /a token is needed/);
  for (const bad of ['podinfo/sub', '..', '.github', 'a b', 'podinfo,../vault', ['ok', 'a/b']]) {
    assert.throws(() => make({ folders: bad }), /FIXES_FOLDERS lists ".*", which is not a folder name/, String(bad));
    assert.throws(() => make({ freeFolders: bad }), /FIXES_FREE_FOLDERS lists ".*", which is not a folder name/, String(bad));
  }
  for (const bad of ['many', '3.5', '-1', '1e3', ' 2', '12345']) {
    assert.throws(() => make({ maxPerDay: bad }), /FIXES_MAX_PER_DAY must be a whole number/, bad);
    assert.throws(() => make({ maxOpen: bad }), /FIXES_MAX_OPEN must be a whole number/, bad);
  }
  // A path may be written with slashes around it, and a list with spaces, twice the same name, or as a list.
  assert.deepEqual(make({ path: '/clusters/home/apps/', folders: ' b , a,b,, ', freeFolders: ['z', 'a'] }).folders(), { propose: ['a', 'b'], free: ['a', 'z'] });
  assert.deepEqual(make({}).folders(), { propose: [], free: [] }, 'a list left out allows nothing');
  assert.deepEqual(make({ folders: '', freeFolders: null }).folders(), { propose: [], free: [] });
});

test('the two lists of folders, as they were set', async () => {
  const { fixes } = setup();
  assert.deepEqual(fixes.folders(), { propose: ['backup', 'podinfo'], free: ['media', 'podinfo'] });
  const tool = fixTools(fixes).find(t => t.name === 'fixes_folders');
  assert.deepEqual(await tool.run({}), { propose: ['backup', 'podinfo'], free: ['media', 'podinfo'] });
});

test('a list of folders that was left out allows nothing there', async () => {
  // Neither list: nothing is read, proposed or raised.
  const none = setup({ folders: '', freeFolders: '' });
  await refused(none.fixes.files({ folder: 'podinfo' }), 403, /^reading is not allowed in the folder "podinfo", only in no folder at all$/);
  await refused(none.fixes.read({ path: FILE }), 403, /reading is not allowed in the folder "podinfo", only in no folder at all/);
  await refused(none.fixes.find({ folder: 'podinfo', kind: 'Deployment', name: 'podinfo' }), 403, /reading is not allowed/);
  await refused(proposeOne(none.fixes), 403, /^proposing a fix is not allowed in the folder "podinfo", only in no folder at all$/);
  await refused(raiseOne(none.fixes), 403, /^raising a value is not allowed in the folder "podinfo", only in no folder at all$/);
  assert.deepEqual(writes(none.github), []);

  // Only where a fix is proposed: no value is raised, and a harmless proposal waits for a person.
  const held = setup({ freeFolders: '' });
  assert.equal((await held.fixes.read({ path: FILE })).text, DEPLOY);
  await refused(raiseOne(held.fixes), 403, /raising a value is not allowed in the folder "podinfo", only in no folder at all/);
  assert.deepEqual(writes(held.github), []);
  const proposal = await held.fixes.propose({ ...WORDS, files: [{ path: FILE, text: RAISED }] });
  assert.deepEqual(proposal.verdict, {
    harmless: true,
    free: false,
    changes: [{ path: FILE, at: LIMIT, from: '64Mi', to: '128Mi' }],
    reasons: ['the folder podinfo is not one where ämtli merges on its own (there is none)'],
  });
  assert.match(held.github.pull(proposal.number).body, /This waits for a person to merge it\./);

  // Only where a value is raised: no fix is proposed as whole files, and the raise works.
  const free = setup({ folders: '' });
  await refused(proposeOne(free.fixes), 403, /proposing a fix is not allowed in the folder "podinfo", only in no folder at all/);
  assert.deepEqual(writes(free.github), []);
  assert.equal((await raiseOne(free.fixes)).verdict.free, true);
});

test('the manifests of a folder: plain YAML files, its sub-folders included', async () => {
  const { github, fixes } = setup({
    files: {
      'apps/podinfo/link.yaml': { link: 'deployment.yaml' },
      'apps/podinfo/run.yaml': { text: 'a: 1\n', mode: '100755' },
      'apps/podinfo/odd name.yaml': 'a: 1\n',
      'apps/podinfo/.hidden.yaml': 'a: 1\n',
      'apps/podinfo/.git/config.yaml': 'a: 1\n',
      'apps/podinfomore/x.yaml': 'a: 1\n',
    },
  });
  assert.deepEqual(await fixes.files({ folder: 'podinfo' }), {
    folder: 'podinfo',
    files: [
      { path: 'podinfo/deployment.yaml', bytes: Buffer.byteLength(DEPLOY) },
      { path: 'podinfo/jobs/cleanup.yaml', bytes: Buffer.byteLength(CRON) + 1 },
      { path: 'podinfo/kustomization.yaml', bytes: Buffer.byteLength(KUSTOMIZATION) },
      { path: 'podinfo/service.yaml', bytes: Buffer.byteLength(SERVICE) },
    ],
    complete: true,
  });
  // Read in the union of both lists, and nowhere else.
  assert.deepEqual((await fixes.files({ folder: 'backup' })).files.map(f => f.path), ['backup/cronjob.yaml']);
  assert.deepEqual((await fixes.files({ folder: 'media' })).files.map(f => f.path), ['media/deployment.yaml']);
  await refused(fixes.files({ folder: 'vault' }), 403, /reading is not allowed in the folder "vault", only in backup, media, podinfo/);
  await refused(fixes.files({ folder: 'podinfomore' }), 403, /"podinfomore"/);
  for (const folder of ['', undefined, '.', '..', 'podinfo/jobs', '../vault', '/podinfo', 'podinfo/', '.github', 7]) await refused(fixes.files({ folder }), 400, /is not a folder name/);
  await refused(fixes.files(), 400, /is not a folder name/);
  for (const folder of [['podinfo'], { toString: () => 'podinfo' }]) await refused(fixes.files({ folder }), 400, /is not a folder name/);
  assert.deepEqual(writes(github), []);
});

test('a folder with more files than are listed says so', async () => {
  const many = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`apps/podinfo/many/f${String(i).padStart(3, '0')}.yaml`, `n: ${i}\n`]));
  const { fixes } = setup({ files: many });
  const listed = await fixes.files({ folder: 'podinfo' });
  assert.equal(listed.files.length, 200);
  assert.equal(listed.complete, false);
  assert.equal(listed.files[0].path, 'podinfo/deployment.yaml');
  const found = await fixes.find({ folder: 'podinfo', kind: 'Deployment', name: 'podinfo' });
  assert.equal(found.complete, false);
  assert.equal(found.found.length, 1);
});

test('a repository GitHub cannot list whole is not read in part', async () => {
  const ctx = setup();
  ctx.github.truncated = true;
  const why = /example\/gitops holds more files than GitHub lists at once; ämtli cannot read it whole/;
  await refused(ctx.fixes.files({ folder: 'podinfo' }), 409, why);
  await refused(ctx.fixes.read({ path: FILE }), 409, why);
  await refused(ctx.fixes.find({ folder: 'podinfo', kind: 'Deployment', name: 'podinfo' }), 409, why);
  await refused(raiseOne(ctx.fixes), 409, why);
  await refused(proposeOne(ctx.fixes), 409, why);
  assert.deepEqual(writes(ctx.github), []);
  // A fix that is there is not merged on half a listing either.
  ctx.github.truncated = false;
  const fix = await raiseOne(ctx.fixes);
  ctx.github.check(fix.sha);
  ctx.github.truncated = true;
  await refused(ctx.fixes.merge({ number: fix.number, sha: fix.sha }), 409, why);
  untouched(ctx);
});

test('one manifest, as it stands on the branch the cluster follows', async () => {
  const { github, fixes } = setup({
    files: {
      'apps/podinfo/link.yaml': { link: 'deployment.yaml' },
      'apps/podinfo/run.yaml': { text: 'a: 1\n', mode: '100755' },
      'apps/podinfo/big.yaml': `a: ${'x'.repeat(64 * 1024)}\n`,
      'apps/podinfo/fits.yaml': `a: ${'x'.repeat(64 * 1024 - 4)}\n`,
      'apps/podinfo/latin.yaml': { bytes: Buffer.from([0x61, 0x3a, 0x20, 0xe4, 0x0a]) },
      'apps/podinfo/marked.yaml': { bytes: Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x3a, 0x20, 0x31, 0x0a]) },
    },
  });
  assert.deepEqual(await fixes.read({ path: FILE }), { path: FILE, sha: github.blob(DEPLOY), text: DEPLOY });
  assert.equal((await fixes.read({ path: 'podinfo/jobs/cleanup.yaml' })).text, CRON.replace('name: backup', 'name: cleanup'));
  assert.equal((await fixes.read({ path: 'backup/cronjob.yaml' })).text, CRON);
  assert.equal((await fixes.read({ path: 'media/deployment.yaml' })).text, deployment('media'));
  assert.equal(Buffer.byteLength((await fixes.read({ path: 'podinfo/fits.yaml' })).text), 64 * 1024);
  // A byte order mark is part of the text: the judge counts every byte.
  assert.equal((await fixes.read({ path: 'podinfo/marked.yaml' })).text, `${String.fromCharCode(0xfeff)}a: 1\n`);

  const notAPath = /is not a manifest's path: a folder under apps, plain names, and \.yaml or \.yml at the end/;
  for (const path of [
    '', undefined, 7, 'podinfo', 'deployment.yaml', '/podinfo/deployment.yaml', 'podinfo/deployment.yaml/', 'podinfo//deployment.yaml', 'podinfo/./deployment.yaml',
    'podinfo/../vault/deployment.yaml', '../apps/podinfo/deployment.yaml', 'podinfo/..', 'podinfo/notes.txt', 'podinfo/deployment.json', 'podinfo/deployment.yaml.bak',
    'podinfo/.hidden.yaml', 'podinfo/odd name.yaml', 'podinfo/deployment.yaml\n', 'podinfo\\deployment.yaml', 'apps/podinfo/deployment.yaml/..', `podinfo/${'a'.repeat(300)}.yaml`,
    `podinfo/${'a'.repeat(101)}.yaml`, 'podinfo/%2e%2e/vault/deployment.yaml',
  ]) await refused(fixes.read({ path }), 400, notAPath);
  await refused(fixes.read(), 400, notAPath);
  // What only prints like a path is not one.
  for (const path of [[FILE], { toString: () => FILE }, new String(FILE)]) await refused(fixes.read({ path }), 400, notAPath);
  await refused(fixes.read({ path: 'vault/deployment.yaml' }), 403, /reading is not allowed in the folder "vault", only in backup, media, podinfo/);
  await refused(fixes.read({ path: 'apps/podinfo/deployment.yaml' }), 403, /in the folder "apps"/);
  const none = /no file .* on main; ämtli reads and changes plain files that are there, and adds none/;
  await refused(fixes.read({ path: 'podinfo/nothing.yaml' }), 404, none);
  await refused(fixes.read({ path: 'podinfo/jobs/deployment.yaml' }), 404, none);
  // A link could point anywhere, and a program is not a manifest.
  await refused(fixes.read({ path: 'podinfo/link.yaml' }), 404, none);
  await refused(fixes.read({ path: 'podinfo/run.yaml' }), 404, none);
  await refused(fixes.read({ path: 'podinfo/big.yaml' }), 400, /podinfo\/big\.yaml is 65540 bytes, and ämtli reads at most 65536/);
  await refused(fixes.read({ path: 'podinfo/latin.yaml' }), 409, /podinfo\/latin\.yaml is not text/);
  assert.deepEqual(writes(github), []);
});

test('the branch the cluster follows need not be main', async () => {
  const { github, fixes } = setup({ base: 'cluster' });
  const other = DEPLOY.replace('memory: 64Mi ', 'memory: 100Mi ');
  github.write('cluster', { 'apps/podinfo/deployment.yaml': other });
  assert.equal((await fixes.read({ path: FILE })).text, other);
  const fix = await raiseOne(fixes, { changes: [change({ to: '200Mi' })] });
  assert.equal(github.pull(fix.number).base, 'cluster');
  assert.deepEqual(fix.verdict.changes, [{ path: FILE, at: LIMIT, from: '100Mi', to: '200Mi' }]);
  github.check(fix.sha);
  assert.equal((await fixes.merge({ number: fix.number, sha: fix.sha })).merged, true);
  assert.equal(github.text('apps/podinfo/deployment.yaml', 'cluster'), other.replace('100Mi', '200Mi'));
  assert.equal(github.text('apps/podinfo/deployment.yaml', 'main'), DEPLOY, 'main was never touched');
  // A fix that goes into another branch is not one of this server's.
  const stray = handFix(github, { 'apps/podinfo/deployment.yaml': RAISED });
  await refused(fixes.merge(stray), 409, /goes into main, not into cluster/);
});

test('the documents of a folder that are one kind and name, with the values that may be raised', async () => {
  const two = `${SERVICE}---\n${deployment('twin')}---\n${deployment('twin').replace('namespace: demo', 'namespace: other')}`;
  const { github, fixes } = setup({
    files: {
      'apps/podinfo/two.yaml': two,
      'apps/podinfo/values-prod.yaml': deployment('valued'),
      'apps/podinfo/broken.yaml': 'kind: [Deployment\n',
      'apps/podinfo/warned.yaml': 'kind: !example Deployment\n',
      'apps/podinfo/alias.yaml': 'kind: *lost\n',
      'apps/podinfo/big.yaml': `a: ${'x'.repeat(64 * 1024)}\n`,
      'apps/podinfo/latin.yaml': { bytes: Buffer.from([0x61, 0x3a, 0x20, 0xe4, 0x0a]) },
      'apps/podinfo/link.yaml': { link: 'deployment.yaml' },
    },
  });
  const skipped = [
    { path: 'podinfo/alias.yaml', why: 'it does not parse: Unresolved alias *lost: no anchor of that name is set before it' },
    { path: 'podinfo/big.yaml', why: 'podinfo/big.yaml is 65540 bytes, and ämtli reads at most 65536' },
    { path: 'podinfo/broken.yaml', why: 'it does not parse: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1:' },
    { path: 'podinfo/latin.yaml', why: 'podinfo/latin.yaml is not text' },
    { path: 'podinfo/warned.yaml', why: 'it does not parse: Unresolved tag: !example at line 1, column 7:' },
  ];
  assert.deepEqual(await fixes.find({ folder: 'podinfo', kind: 'Deployment', name: 'podinfo' }), {
    found: [{
      path: FILE,
      index: 0,
      kind: 'Deployment',
      name: 'podinfo',
      namespace: 'demo',
      knobs: [
        { at: `${POD}.terminationGracePeriodSeconds`, value: '30', upTo: '60' },
        { at: LIMIT, value: '64Mi', container: 'app', upTo: '128Mi' },
        { at: `${APP}.resources.limits.cpu`, value: '1', container: 'app', upTo: '2' },
        { at: `${APP}.resources.requests.memory`, value: '48Mi', container: 'app', upTo: '64Mi' },
        { at: `${APP}.resources.requests.cpu`, value: '100m', container: 'app', upTo: '200m' },
        { at: `${APP}.livenessProbe.timeoutSeconds`, value: '1', container: 'app', upTo: '2' },
        { at: `${APP}.livenessProbe.failureThreshold`, value: '3', container: 'app', upTo: '6' },
      ],
    }],
    skipped,
    complete: true,
  });
  // Two documents of one file that share kind and name are both found, each
  // with its place. A raise tells documents apart by kind and name alone, so
  // neither is offered, and fixes_raise refuses them as find said.
  const twins = await fixes.find({ folder: 'podinfo', kind: 'Deployment', name: 'twin' });
  const twice = 'the file holds 2 documents that are Deployment twin, and a raise tells them apart by kind and name alone';
  assert.deepEqual(twins.found.map(d => [d.path, d.index, d.namespace, d.knobs.length, d.knobs.every(k => k.upTo === null), d.held]), [
    ['podinfo/two.yaml', 1, 'demo', 7, true, twice],
    ['podinfo/two.yaml', 2, 'other', 7, true, twice],
  ]);
  await refused(fixes.raise({ ...WORDS, changes: [change({ path: 'podinfo/two.yaml', name: 'twin' })] }), 400, /2 documents in the file are Deployment twin/);
  // A file the judge does not rule on: listed, and not offered either.
  const valued = await fixes.find({ folder: 'podinfo', kind: 'Deployment', name: 'valued' });
  assert.deepEqual(valued.found.map(d => [d.path, d.knobs.every(k => k.upTo === null), d.held]), [['podinfo/values-prod.yaml', true, 'it is a Helm values file, where a path means what the chart makes of it']]);
  await refused(fixes.raise({ ...WORDS, changes: [change({ path: 'podinfo/values-prod.yaml', name: 'valued' })] }), 400, /it is a Helm values file/);
  // In a sub-folder, and a kind with deadlines of its own.
  const cron = await fixes.find({ folder: 'podinfo', kind: 'CronJob', name: 'cleanup' });
  assert.deepEqual(cron.found.map(d => d.path), ['podinfo/jobs/cleanup.yaml']);
  assert.deepEqual(cron.found[0].knobs, [
    { at: 'spec.jobTemplate.spec.activeDeadlineSeconds', value: '1800', upTo: '3600' },
    { at: 'spec.startingDeadlineSeconds', value: '300', upTo: '600' },
    { at: 'spec.jobTemplate.spec.template.spec.containers[0].resources.limits.memory', value: '256Mi', container: 'backup', upTo: '512Mi' },
  ]);
  // A document that is no workload is found, and has nothing to raise.
  assert.deepEqual((await fixes.find({ folder: 'podinfo', kind: 'Service', name: 'podinfo' })).found.map(d => [d.path, d.index, d.knobs]), [['podinfo/service.yaml', 0, []], ['podinfo/two.yaml', 0, []]]);
  // Kind and name are compared as they are written.
  for (const [kind, name] of [['deployment', 'podinfo'], ['Deployment', 'Podinfo'], ['Deployment', 'podinf'], ['Deploy', 'podinfo'], ['StatefulSet', 'podinfo']]) {
    assert.deepEqual(await fixes.find({ folder: 'podinfo', kind, name }), { found: [], skipped, complete: true });
  }
  assert.deepEqual((await fixes.find({ folder: 'media', kind: 'Deployment', name: 'media' })).found.map(d => d.path), ['media/deployment.yaml']);
  await refused(fixes.find({ folder: 'vault', kind: 'Deployment', name: 'vault' }), 403, /reading is not allowed in the folder "vault"/);
  await refused(fixes.find({ folder: '../vault', kind: 'Deployment', name: 'vault' }), 400, /is not a folder name/);
  await refused(fixes.find({ folder: 'podinfo', name: 'podinfo' }), 400, /say the kind of the document to find/);
  await refused(fixes.find({ folder: 'podinfo', kind: 'Deployment' }), 400, /say the name of the document to find/);
  await refused(fixes.find({ folder: 'podinfo', kind: 'Deployment', name: '' }), 400, /say the name/);
  await refused(fixes.find({ folder: 'podinfo', kind: 7, name: 'podinfo' }), 400, /say the kind/);
  await refused(fixes.find({ folder: 'podinfo', kind: 'Deployment', name: 'x'.repeat(254) }), 400, /say the name/);
  await refused(fixes.find(), 400, /is not a folder name/);
  assert.deepEqual(writes(github), []);
});

test('a file GitHub fails to hand over is a failure, not a file that was skipped', async () => {
  const { github, fixes } = setup();
  github.fail('GET', /\/git\/blobs\//, 502, 'Bad Gateway');
  await refused(fixes.find({ folder: 'podinfo', kind: 'Deployment', name: 'podinfo' }), 502, /GitHub answered 502/);
});

test('a file GitHub hands over in another form than its listing said is not read', async () => {
  const { github } = setup();
  const served = answer => createFixes({
    repo: REPO,
    path: 'apps',
    folders: 'podinfo',
    token: 't',
    fetchImpl: async (url, init) => {
      const res = await github.fetchImpl(url, init);
      if (!new URL(url).pathname.includes('/git/blobs/')) return res;
      return new Response(JSON.stringify(answer(await res.json())), { status: res.status });
    },
  });
  // Not base64, no content, nothing at all, and more bytes than the listing gave it.
  for (const answer of [
    blob => ({ ...blob, encoding: 'utf-8', content: DEPLOY }),
    blob => ({ ...blob, content: undefined }),
    () => null,
    blob => ({ ...blob, content: Buffer.alloc(64 * 1024 + 1, 0x61).toString('base64') }),
  ]) {
    await refused(served(answer).read({ path: FILE }), 409, /^podinfo\/deployment\.yaml cannot be read here$/);
    // A fix is not written on top of a file that could not be read.
    await refused(served(answer).propose({ ...WORDS, files: [{ path: FILE, text: RAISED }] }), 409, /cannot be read here/);
  }
  assert.deepEqual(writes(github), []);
  // The same wrapper with the answer left alone reads the file.
  assert.equal((await served(blob => blob).read({ path: FILE })).text, DEPLOY);
});

test('a raise: one value goes up, in a commit and a pull request of its own', async () => {
  const { github, fixes, main } = setup();
  const fix = await raiseOne(fixes);
  assert.deepEqual(fix, {
    number: 41,
    url: 'https://github.com/example/gitops/pull/41',
    branch: branchOf('podinfo-oom', 'podinfo/oom'),
    sha: github.branches.get(branchOf('podinfo-oom', 'podinfo/oom')),
    verdict: { harmless: true, free: true, changes: [{ path: FILE, at: LIMIT, from: '64Mi', to: '128Mi' }], reasons: [] },
  });
  // One commit on what main was, and in it that one file with that one value.
  const commit = github.commit(fix.sha);
  assert.deepEqual(commit.parents, [main]);
  assert.deepEqual(github.changedBetween(main, fix.sha), ['apps/podinfo/deployment.yaml']);
  assert.equal(github.text('apps/podinfo/deployment.yaml', fix.branch), RAISED);
  assert.deepEqual(github.entry('apps/podinfo/deployment.yaml', fix.branch), { mode: '100644', type: 'blob', sha: github.blob(RAISED) });
  assert.equal(github.branches.get('main'), main, 'nothing is written to main');
  assert.deepEqual(writes(github), ['POST /git/blobs', 'POST /git/trees', 'POST /git/commits', 'POST /git/refs', 'POST /pulls']);
  assert.ok(github.seen.every(call => call.auth === 'Bearer ghs-secret'));

  const pr = github.pull(fix.number);
  assert.equal(pr.base, 'main');
  assert.equal(pr.head, fix.branch);
  assert.equal(pr.draft, false);
  assert.equal(pr.title, 'Raise resources.limits.memory of Deployment podinfo');
  assert.equal(pr.body, `ämtli found a problem in the cluster and proposes this change for it.

The problem, as ämtli puts it:

~~~text
podinfo is killed for memory
~~~

Why this change should help. This is ämtli's own reasoning, and no person has checked it:

~~~text
The container app was OOMKilled three times within the hour.
~~~

What changes:

- \`podinfo/deployment.yaml\`: \`spec.template.spec.containers[0].resources.limits.memory\` from \`64Mi\` to \`128Mi\`

ämtli merges this itself once every check on it is green. It changes only numbers from its short list, each within its bounds, in a folder where ämtli may do that alone.

${mark('podinfo/oom')}`);
  assert.equal(commit.message, `Raise resources.limits.memory of Deployment podinfo

ämtli proposes this for a problem it found in the cluster. What the
problem is, and why this should help, is in the pull request of the
branch ${branchOf('podinfo-oom', 'podinfo/oom')}.

podinfo/deployment.yaml: spec.template.spec.containers[0].resources.limits.memory 64Mi -> 128Mi`);
});

test('a raise of several values, in up to three files of one folder', async () => {
  const { github, fixes, main } = setup({ files: { 'apps/podinfo/second.yaml': deployment('second'), 'apps/podinfo/third.yaml': deployment('third') } });
  const fix = await fixes.raise({
    ...WORDS,
    changes: [
      change({ at: `${APP}.resources.requests.memory`, to: '96Mi' }),
      change(),
      change({ path: 'podinfo/second.yaml', name: 'second', at: `${APP}.livenessProbe.timeoutSeconds`, to: 2 }),
      change({ path: 'podinfo/third.yaml', name: 'third', at: `${APP}.resources.limits.cpu`, to: '1500m' }),
    ],
  });
  assert.equal(fix.verdict.harmless, true);
  assert.deepEqual(fix.verdict.changes, [
    { path: FILE, at: LIMIT, from: '64Mi', to: '128Mi' },
    { path: FILE, at: `${APP}.resources.requests.memory`, from: '48Mi', to: '96Mi' },
    { path: 'podinfo/second.yaml', at: `${APP}.livenessProbe.timeoutSeconds`, from: '1', to: '2' },
    { path: 'podinfo/third.yaml', at: `${APP}.resources.limits.cpu`, from: '"1"', to: '"1500m"' },
  ]);
  assert.deepEqual(github.changedBetween(main, fix.sha), ['apps/podinfo/deployment.yaml', 'apps/podinfo/second.yaml', 'apps/podinfo/third.yaml']);
  assert.equal(github.text('apps/podinfo/deployment.yaml', fix.branch), RAISED.replace('memory: 48Mi', 'memory: 96Mi'));
  assert.equal(github.text('apps/podinfo/second.yaml', fix.branch), deployment('second').replace('timeoutSeconds: 1', 'timeoutSeconds: 2'));
  assert.equal(github.text('apps/podinfo/third.yaml', fix.branch), deployment('third').replace('cpu: "1"', 'cpu: "1500m"'), 'the quotes stay');
  // The title names the first change as it was asked for, and counts the rest.
  assert.equal(github.pull(fix.number).title, 'Raise resources.requests.memory of Deployment podinfo and 3 more');
  assert.equal(github.commit(fix.sha).message.split('\n')[0], 'Raise resources.requests.memory of Deployment podinfo and 3 more');
  assert.deepEqual(github.commit(fix.sha).message.split('\n').slice(-4), [
    `podinfo/deployment.yaml: ${LIMIT} 64Mi -> 128Mi`,
    `podinfo/deployment.yaml: ${APP}.resources.requests.memory 48Mi -> 96Mi`,
    `podinfo/second.yaml: ${APP}.livenessProbe.timeoutSeconds 1 -> 2`,
    `podinfo/third.yaml: ${APP}.resources.limits.cpu "1" -> "1500m"`,
  ]);
  // And all of it is merged as one.
  github.check(fix.sha);
  assert.equal((await fixes.merge({ number: fix.number, sha: fix.sha })).merged, true);
});

test('a raise is refused before anything is written', async () => {
  const twins = `${deployment('twin')}---\n${deployment('twin')}`;
  const { github, fixes } = setup({
    files: {
      'apps/podinfo/twins.yaml': twins,
      'apps/podinfo/values.yaml': deployment('chart'),
      'apps/podinfo/a.yaml': deployment('a'),
      'apps/podinfo/b.yaml': deployment('b'),
      'apps/podinfo/c.yaml': deployment('c'),
      'apps/podinfo/link.yaml': { link: 'deployment.yaml' },
    },
  });
  const raise = (changes, more = {}) => fixes.raise({ ...WORDS, changes, ...more });
  const count = /a raise changes 1 to 4 values/;
  await refused(raise([]), 400, count);
  await refused(raise(undefined), 400, count);
  await refused(raise('all of them'), 400, count);
  await refused(raise([change(), change({ at: `${APP}.resources.limits.cpu`, to: '2' }), change({ at: `${APP}.resources.requests.cpu`, to: '200m' }), change({ at: `${APP}.livenessProbe.timeoutSeconds`, to: '2' }), change({ at: `${APP}.livenessProbe.failureThreshold`, to: '6' })]), 400, count);
  const said = /each change says path, kind, name, at and to, as text/;
  for (const field of ['kind', 'name', 'at', 'to']) {
    await refused(raise([change({ [field]: undefined })]), 400, said);
    await refused(raise([change({ [field]: '' })]), 400, said);
    await refused(raise([change({ [field]: ['128Mi'] })]), 400, said);
  }
  await refused(raise([null]), 400, said);
  await refused(raise([change({ to: Number.NaN })]), 400, said);
  await refused(raise([change({ to: Infinity })]), 400, said);
  const notAPath = /is not a manifest's path/;
  for (const path of [undefined, '', 'podinfo', 'podinfo/../vault/deployment.yaml', '/podinfo/deployment.yaml', 'podinfo/notes.txt']) await refused(raise([change({ path })]), 400, notAPath);
  await refused(raise([change(), change({ path: 'media/deployment.yaml', name: 'media' })]), 400, /one fix stays in one folder, and this one names podinfo and media/);
  // Four values in four files are one file too many.
  await refused(raise([change(), change({ path: 'podinfo/a.yaml', name: 'a' }), change({ path: 'podinfo/b.yaml', name: 'b' }), change({ path: 'podinfo/c.yaml', name: 'c' })]), 400, /a raise changes values in at most 3 files/);
  await refused(raise([change(), change({ to: '100Mi' })]), 400, /a value is raised twice/);
  // Only where a value may be raised: not where a fix may only be proposed, and not elsewhere.
  await refused(raise([{ path: 'backup/cronjob.yaml', kind: 'CronJob', name: 'backup', at: 'spec.startingDeadlineSeconds', to: '600' }]), 403, /raising a value is not allowed in the folder "backup", only in media, podinfo/);
  await refused(raise([change({ path: 'vault/deployment.yaml', name: 'vault' })]), 403, /raising a value is not allowed in the folder "vault"/);
  await refused(raise([change({ path: 'podinfo/nothing.yaml' })]), 404, /no file podinfo\/nothing\.yaml on main/);
  await refused(raise([change({ path: 'podinfo/link.yaml' })]), 404, /no file podinfo\/link\.yaml on main/);

  // The document: exactly one of that kind and name.
  await refused(raise([change({ name: 'nobody' })]), 400, /^podinfo\/deployment\.yaml: no document in the file is Deployment nobody$/);
  await refused(raise([change({ kind: 'StatefulSet' })]), 400, /no document in the file is StatefulSet podinfo/);
  await refused(raise([change({ path: 'podinfo/twins.yaml', name: 'twin' })]), 400, /^podinfo\/twins\.yaml: 2 documents in the file are Deployment twin; ämtli changes one it can tell apart$/);
  await refused(raise([{ path: 'podinfo/service.yaml', kind: 'Service', name: 'podinfo', at: 'spec.ports[0].port', to: '9899' }]), 400, /a Service of this group is not a workload ämtli raises values in/);
  // The value: one that is there, and on the list. Nothing is added.
  await refused(raise([change({ at: 'spec.replicas', to: '2' })]), 400, /Deployment podinfo has no spec\.replicas, or it is not a value ämtli may raise; nothing is added to a file/);
  await refused(raise([change({ at: `${APP}.readinessProbe.timeoutSeconds`, to: '2' })]), 400, /nothing is added to a file/);
  await refused(raise([change({ at: `${POD}.containers[1].resources.limits.memory` })]), 400, /nothing is added to a file/);
  await refused(raise([change({ at: 'spec.template.spec.containers[0].resources.limits["memory"]' })]), 400, /is not a path as fixes_find lists it/);
  // The new value: written as an amount, up, at most twice, under the cap.
  await refused(raise([change({ to: '64Mi' })]), 400, /^podinfo\/deployment\.yaml: spec\.template\.spec\.containers\[0\]\.resources\.limits\.memory: 64Mi is not above 64Mi, and only a raise needs no person$/);
  await refused(raise([change({ to: '32Mi' })]), 400, /32Mi is not above 64Mi/);
  await refused(raise([change({ to: '129Mi' })]), 400, /129Mi is more than twice 64Mi/);
  await refused(raise([change({ to: '1Gi' })]), 400, /1Gi is more than twice 64Mi/);
  await refused(raise([change({ at: `${APP}.livenessProbe.failureThreshold`, to: '7' })]), 400, /7 is more than twice 3/);
  await refused(raise([change({ to: 'plenty' })]), 400, /"plenty" is not an amount of memory as this judge reads one/);
  await refused(raise([change({ to: '128Mi # and more' })]), 400, /is not an amount of memory/);
  await refused(raise([change({ to: '128Mi\n              cpu: "64"' })]), 400, /is not an amount of memory/);
  await refused(raise([change({ at: `${APP}.livenessProbe.timeoutSeconds`, to: 1.5 })]), 400, /"1\.5" is not a whole number/);
  // What only the whole shows: a request above its limit, and a file the judge does not rule on.
  await refused(raise([change({ at: `${APP}.resources.requests.memory`, to: '96Mi' })]), 400, /the judge does not call the result harmless, so nothing is opened: podinfo\/deployment\.yaml: .*the request for memory would stand above its limit/);
  await refused(raise([change({ path: 'podinfo/values.yaml', name: 'chart' })]), 400, /the judge does not call the result harmless, so nothing is opened: podinfo\/values\.yaml: it is a Helm values file/);
  // The words are needed too.
  await refused(raiseOne(fixes, { key: '' }), 400, /a fix needs a key/);
  await refused(raiseOne(fixes, { problem: ' \n ' }), 400, /say what the problem is/);
  await refused(raiseOne(fixes, { why: undefined }), 400, /say why the change is wanted/);
  await refused(fixes.raise(), 400, /a fix needs a key/);

  assert.deepEqual(writes(github), [], 'not one of them wrote anything');
  assert.deepEqual([...github.branches.keys()], ['main']);
});

test('where the cap is what stops a raise, the refusal says so', async () => {
  const { fixes } = setup({ files: { 'apps/podinfo/deployment.yaml': DEPLOY.replace('memory: 64Mi ', 'memory: 1536Mi ') } });
  await refused(raiseOne(fixes, { changes: [change({ to: '2049Mi' })] }), 400, /2049Mi is above 2Gi, the most ämtli sets on its own/);
  const fix = await raiseOne(fixes, { changes: [change({ to: '2Gi' })] });
  assert.deepEqual(fix.verdict.changes, [{ path: FILE, at: LIMIT, from: '1536Mi', to: '2Gi' }]);
});

test('a fix as whole files: one commit, one pull request, and a person merges it', async () => {
  const { github, fixes, main } = setup();
  const text = DEPLOY.replace('replicas: 1', 'replicas: 2');
  const fix = await proposeOne(fixes);
  assert.deepEqual(fix, {
    number: 41,
    url: 'https://github.com/example/gitops/pull/41',
    branch: branchOf('podinfo-replicas', 'podinfo/replicas'),
    sha: github.branches.get(branchOf('podinfo-replicas', 'podinfo/replicas')),
    verdict: {
      harmless: false,
      free: false,
      changes: [{ path: FILE, at: 'spec.replicas', from: '1', to: '2' }],
      reasons: ['podinfo/deployment.yaml: spec.replicas is not a value ämtli may raise on its own'],
    },
  });
  assert.deepEqual(github.commit(fix.sha).parents, [main]);
  assert.deepEqual(github.changedBetween(main, fix.sha), ['apps/podinfo/deployment.yaml']);
  assert.equal(github.text('apps/podinfo/deployment.yaml', fix.branch), text);
  assert.deepEqual(writes(github), ['POST /git/blobs', 'POST /git/trees', 'POST /git/commits', 'POST /git/refs', 'POST /pulls']);
  const pr = github.pull(fix.number);
  assert.equal(pr.title, 'Fix: podinfo is killed for memory');
  assert.equal(pr.body, `ämtli found a problem in the cluster and proposes this change for it.

The problem, as ämtli puts it:

~~~text
podinfo is killed for memory
~~~

Why this change should help. This is ämtli's own reasoning, and no person has checked it:

~~~text
The container app was OOMKilled three times within the hour.
~~~

What changes:

- \`podinfo/deployment.yaml\`

This waits for a person to merge it. ämtli merges on its own only a change it can show to be harmless, in a folder it was given for that. What stands against it here:

~~~text
podinfo/deployment.yaml: spec.replicas is not a value ämtli may raise on its own
~~~

${mark('podinfo/replicas')}`);
  assert.equal(github.commit(fix.sha).message, `Fix podinfo/deployment.yaml

ämtli proposes this for a problem it found in the cluster. What the
problem is, and why this should help, is in the pull request of the
branch ${branchOf('podinfo-replicas', 'podinfo/replicas')}.

podinfo/deployment.yaml`);
  // Green checks do not make it one ämtli merges.
  github.check(fix.sha);
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'not-harmless', /spec\.replicas is not a value ämtli may raise on its own/);
  assert.equal(github.branches.get('main'), main);
});

test('a fix of several files, and one that turns out to be a raise', async () => {
  const { github, fixes, main } = setup();
  const three = await fixes.propose({
    ...WORDS,
    key: 'podinfo/three',
    files: [
      { path: 'podinfo/service.yaml', text: SERVICE.replace('9898', '9899') },
      { path: FILE, text: DEPLOY.replace('replicas: 1', 'replicas: 3') },
      { path: 'podinfo/jobs/cleanup.yaml', text: CRON.replace('name: backup', 'name: cleanup').replace('"15 6', '"30 6') },
    ],
  });
  assert.deepEqual(github.changedBetween(main, three.sha), ['apps/podinfo/deployment.yaml', 'apps/podinfo/jobs/cleanup.yaml', 'apps/podinfo/service.yaml']);
  assert.equal(github.commit(three.sha).message.split('\n')[0], 'Fix podinfo/service.yaml and 2 more');
  assert.deepEqual(github.commit(three.sha).message.split('\n').slice(-3), ['podinfo/service.yaml', 'podinfo/deployment.yaml', 'podinfo/jobs/cleanup.yaml']);
  assert.match(github.pull(three.number).body, /What changes:\n\n- `podinfo\/service\.yaml`\n- `podinfo\/deployment\.yaml`\n- `podinfo\/jobs\/cleanup\.yaml`\n\nThis waits for a person/);

  // Whole files that differ in nothing but a number that goes up: the judge says so, and the folder decides the rest.
  const free = await fixes.propose({ ...WORDS, files: [{ path: FILE, text: RAISED }] });
  assert.deepEqual(free.verdict, { harmless: true, free: true, changes: [{ path: FILE, at: LIMIT, from: '64Mi', to: '128Mi' }], reasons: [] });
  assert.match(github.pull(free.number).body, /ämtli merges this itself once every check on it is green/);
  const held = await fixes.propose({ ...WORDS, key: 'backup/slow', files: [{ path: 'backup/cronjob.yaml', text: CRON.replace('memory: 256Mi', 'memory: 512Mi') }] });
  assert.equal(held.verdict.harmless, true);
  assert.equal(held.verdict.free, false);
  assert.deepEqual(held.verdict.reasons, ['the folder backup is not one where ämtli merges on its own (media, podinfo)']);
  assert.match(github.pull(held.number).body, /- `backup\/cronjob\.yaml`: `spec\.jobTemplate\.spec\.template\.spec\.containers\[0\]\.resources\.limits\.memory` from `256Mi` to `512Mi`\n\nThis waits for a person to merge it\./);
  assert.match(github.pull(held.number).body, /~~~text\nthe folder backup is not one where ämtli merges on its own \(media, podinfo\)\n~~~/);
});

test('a fix is refused before anything is written', async () => {
  const { github, fixes } = setup({ files: { 'apps/podinfo/link.yaml': { link: 'deployment.yaml' }, 'apps/podinfo/run.yaml': { text: 'a: 1\n', mode: '100755' } } });
  const text = DEPLOY.replace('replicas: 1', 'replicas: 2');
  const propose = (files, more = {}) => fixes.propose({ ...WORDS, files, ...more });
  const count = /a fix changes 1 to 3 files/;
  await refused(propose([]), 400, count);
  await refused(propose(undefined), 400, count);
  await refused(propose({ path: FILE, text }), 400, count);
  await refused(propose([{ path: FILE, text }, { path: 'podinfo/service.yaml', text: 'a: 1\n' }, { path: 'podinfo/kustomization.yaml', text: 'a: 1\n' }, { path: 'podinfo/jobs/cleanup.yaml', text: 'a: 1\n' }]), 400, count);
  const notAPath = /is not a manifest's path: a folder under apps, plain names, and \.yaml or \.yml at the end/;
  for (const path of [
    undefined, '', 'deployment.yaml', 'podinfo', '/podinfo/deployment.yaml', 'podinfo/../vault/deployment.yaml', 'podinfo/./deployment.yaml', '../README.yaml', 'podinfo//deployment.yaml',
    'podinfo/notes.txt', 'podinfo/deployment.json', 'podinfo/.hidden.yaml', '.github/workflows/ci.yml', 'podinfo/a b.yaml',
  ]) await refused(propose([{ path, text }]), 400, notAPath);
  await refused(propose([null]), 400, notAPath);
  await refused(propose([{ path: FILE, text }, { path: 'backup/cronjob.yaml', text: 'a: 1\n' }]), 400, /one fix stays in one folder, and this one names podinfo and backup/);
  // Only where a fix may be proposed: not where values may only be raised, and not elsewhere.
  await refused(propose([{ path: 'media/deployment.yaml', text }]), 403, /proposing a fix is not allowed in the folder "media", only in backup, podinfo/);
  await refused(propose([{ path: 'vault/deployment.yaml', text }]), 403, /proposing a fix is not allowed in the folder "vault", only in backup, podinfo/);
  await refused(propose([{ path: FILE, text }, { path: FILE, text: DEPLOY }]), 400, /a file is named twice/);
  for (const bad of [undefined, null, 7, { yaml: true }, ['a: 1']]) await refused(propose([{ path: FILE, text: bad }]), 400, /podinfo\/deployment\.yaml needs its whole new text/);
  await refused(propose([{ path: FILE, text: `a: ${String.fromCharCode(0xd800)}\n` }]), 400, /needs its whole new text/);
  await refused(propose([{ path: FILE, text: `a: ${'x'.repeat(64 * 1024)}\n` }]), 400, /podinfo\/deployment\.yaml would be 65540 bytes, and a manifest here is at most 65536/);
  await refused(propose([{ path: FILE, text: 'spec: [\n' }]), 400, /podinfo\/deployment\.yaml would not parse as YAML: Flow sequence/);
  await refused(propose([{ path: FILE, text: `${text}---\na: 1\na: 2\n` }]), 400, /would not parse as YAML: Map keys must be unique/);
  // An alias that names no anchor: the parser used here takes it, and nothing that deploys the file does.
  await refused(propose([{ path: FILE, text: text.replace('- name: app', '- name: *lost') }]), 400, /podinfo\/deployment\.yaml would not parse as YAML: Unresolved alias \*lost: no anchor of that name is set before it/);
  // A file that is not there is not added, and a link or a program is not a file here.
  await refused(propose([{ path: 'podinfo/new.yaml', text }]), 404, /no file podinfo\/new\.yaml on main; ämtli reads and changes plain files that are there, and adds none/);
  await refused(propose([{ path: 'podinfo/link.yaml', text }]), 404, /no file podinfo\/link\.yaml/);
  await refused(propose([{ path: 'podinfo/run.yaml', text }]), 404, /no file podinfo\/run\.yaml/);
  await refused(propose([{ path: FILE, text: DEPLOY }]), 409, /podinfo\/deployment\.yaml already reads exactly like this; nothing to propose/);
  await refused(propose([{ path: 'podinfo/service.yaml', text: 'a: 1\n' }, { path: FILE, text: DEPLOY }]), 409, /already reads exactly like this/);
  for (const key of [undefined, '', '   ', 'k'.repeat(201)]) await refused(propose([{ path: FILE, text }], { key }), 400, /a fix needs a key: the name of the problem, the same each time it is found, at most 200 characters/);
  for (const problem of [undefined, '', ' \n\t ']) await refused(propose([{ path: FILE, text }], { problem }), 400, /say what the problem is; it becomes the title of the pull request/);
  for (const why of [undefined, '', ' \n\t ']) await refused(propose([{ path: FILE, text }], { why }), 400, /say why the change is wanted; it goes into the pull request/);
  await refused(fixes.propose(), 400, /a fix needs a key/);

  assert.deepEqual(writes(github), [], 'not one of them wrote anything');
  assert.deepEqual([...github.branches.keys()], ['main']);
  // The largest text that is taken, to the byte.
  const most = `a: ${'x'.repeat(64 * 1024 - 4)}\n`;
  assert.equal(Buffer.byteLength(most), 64 * 1024);
  assert.equal((await propose([{ path: FILE, text: most }])).number, 41);
});

test('one fix at a time for a problem', async () => {
  const { github, fixes, later } = setup();
  const first = await raiseOne(fixes);
  const from = github.seen.length;
  const twin = /#41 is already open for this problem \(podinfo\/oom\); one fix at a time/;
  await refused(raiseOne(fixes, { changes: [change({ at: `${APP}.resources.limits.cpu`, to: '2' })] }), 409, twin);
  await refused(proposeOne(fixes, { key: 'podinfo/oom' }), 409, twin);
  await refused(proposeOne(fixes, { key: '  podinfo/oom  ' }), 409, twin);
  assert.deepEqual(writes(github, from), []);
  // Another problem is another fix, and a key is compared to the letter. Its
  // branch is named from the key in small letters, and the hash of the key
  // tells the two branches apart.
  later(1);
  const capital = await proposeOne(fixes, { key: 'podinfo/OOM' });
  assert.equal(capital.number, 42);
  assert.equal(capital.branch, branchOf('podinfo-oom', 'podinfo/OOM', '20261102T110000Z'));
  // Once the first is closed, the problem may be fixed again.
  github.pull(first.number).state = 'closed';
  later(1);
  assert.equal((await raiseOne(fixes, { changes: [change({ to: '100Mi' })] })).number, 43);
});

test('two keys of the same letters, in the same second: each fix gets a branch of its own', async () => {
  const { github, fixes } = setup();
  const first = await raiseOne(fixes);
  // Another key, the same letters, the same second.
  const second = await proposeOne(fixes, { key: 'Podinfo OOM' });
  assert.equal(second.branch, branchOf('podinfo-oom', 'Podinfo OOM'));
  assert.notEqual(second.branch, first.branch);
  assert.equal(github.pulls.length, 2);
  assert.deepEqual([...github.branches.keys()], ['main', first.branch, second.branch]);
});

test('the fix for a problem is found among many open pull requests', async () => {
  const { github, fixes } = setup();
  const first = await raiseOne(fixes);
  github.write('feature/x', { 'README.md': '# more\n' });
  for (let i = 0; i < 150; i += 1) github.open({ head: 'feature/x', title: `other ${i}` });
  await refused(proposeOne(fixes, { key: 'podinfo/oom' }), 409, new RegExp(`#${first.number} is already open for this problem`));
  assert.equal((await fixes.open()).fixes.length, 1);
  assert.equal((await fixes.open()).complete, true);
});

test('no more than FIXES_MAX_OPEN fixes are open at once, reverts included', async () => {
  const ctx = setup({ maxPerDay: 9 });
  const { github, fixes } = ctx;
  // One fix that was merged and is being taken back, and two that are open.
  const merged = await raiseOne(fixes);
  github.check(merged.sha);
  await fixes.merge({ number: merged.number, sha: merged.sha });
  const back = await fixes.revert({ number: merged.number });
  const second = await proposeOne(fixes);
  const third = await fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  // A pull request that is no fix does not count.
  github.write('feature/x', { 'README.md': '# more\n' });
  github.open({ head: 'feature/x' });

  const from = github.seen.length;
  const full = new RegExp(`^3 fixes are open already \\(#${third.number}, #${second.number}, #${back.number}\\), and FIXES_MAX_OPEN is 3; one has to be merged or closed before another is opened$`);
  await refused(fixes.raise({ ...WORDS, key: 'podinfo/slow', changes: [change({ at: `${APP}.livenessProbe.timeoutSeconds`, to: '2' })] }), 409, full);
  await refused(proposeOne(fixes, { key: 'backup/late', files: [{ path: 'backup/cronjob.yaml', text: CRON.replace('"15 6', '"30 6') }] }), 409, full);
  assert.deepEqual(writes(github, from), []);
  // One less, and there is room again.
  github.pull(second.number).state = 'closed';
  assert.equal((await fixes.raise({ ...WORDS, key: 'podinfo/slow', changes: [change({ at: `${APP}.livenessProbe.timeoutSeconds`, to: '2' })] })).verdict.free, true);

  const one = setup({ maxOpen: '1' });
  await raiseOne(one.fixes);
  await refused(proposeOne(one.fixes), 409, /^1 fix is open already \(#41\), and FIXES_MAX_OPEN is 1; one has to be merged or closed before another is opened$/);
  const none = setup({ maxOpen: 0 });
  await refused(raiseOne(none.fixes), 409, /^FIXES_MAX_OPEN is 0, so no fix is opened$/);
  await refused(proposeOne(none.fixes), 409, /^FIXES_MAX_OPEN is 0, so no fix is opened$/);
  assert.deepEqual(writes(none.github), []);
});

test('with more open pull requests than can be read, no fix is opened', async () => {
  const { github, fixes } = setup();
  github.write('feature/x', { 'README.md': '# more\n' });
  for (let i = 0; i < 500; i += 1) github.open({ head: 'feature/x', title: `other ${i}` });
  const from = github.seen.length;
  const why = /more than 500 pull requests are open in example\/gitops; ämtli cannot count its fixes among them and opens none/;
  await refused(raiseOne(fixes), 409, why);
  await refused(proposeOne(fixes), 409, why);
  assert.deepEqual(writes(github, from), []);
  assert.equal((await fixes.open()).complete, false);
});

test('a branch whose pull request GitHub refused is taken back', async () => {
  const { github, fixes } = setup();
  github.fail('POST', /\/pulls$/, 422, 'Validation Failed');
  await refused(raiseOne(fixes), 422, /GitHub answered 422: Validation Failed/);
  assert.deepEqual(writes(github), ['POST /git/blobs', 'POST /git/trees', 'POST /git/commits', 'POST /git/refs', 'POST /pulls', `DELETE /git/refs/heads/${encodeURIComponent(branchOf('podinfo-oom', 'podinfo/oom'))}`]);
  assert.deepEqual([...github.branches.keys()], ['main']);
  assert.equal(github.pulls.length, 0);
  // If the branch cannot be taken back either, the reason told is still the first.
  github.fail('POST', /\/pulls$/, 403, 'Forbidden');
  github.fail('DELETE', /\/git\/refs\//, 500, 'cannot delete');
  await refused(proposeOne(fixes), 403, /GitHub answered 403: Forbidden/);
  // Nothing is left half done when an earlier step fails.
  github.fail('POST', /\/git\/commits$/, 500, 'Server Error');
  await refused(raiseOne(fixes, { key: 'podinfo/other' }), 500, /Server Error/);
  assert.equal(github.pulls.length, 0);
});

/** A server on the fake whose calls go through `wrap(github, url, init)` first. */
function wrapped(wrap, options = {}) {
  const ctx = setup({ ...options, fetchImpl: (url, init = {}) => wrap(ctx.github, url, init) });
  return ctx;
}
const isCall = (url, init, method, path) => (init.method ?? 'GET') === method && path.test(new URL(url).pathname);

test('a pull request GitHub opened whose answer was lost on the way is found, and its branch stays', async () => {
  let lose = 1;
  const ctx = wrapped(async (github, url, init) => {
    const res = await github.fetchImpl(url, init);
    if (lose > 0 && isCall(url, init, 'POST', /\/pulls$/)) {
      lose -= 1;
      return new Response('{"message":"Bad Gateway"}', { status: 502 });
    }
    return res;
  });
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  assert.equal(fix.number, 41);
  assert.equal(fix.branch, branchOf('podinfo-oom', 'podinfo/oom'));
  assert.equal(fix.sha, github.branches.get(fix.branch));
  assert.equal(github.pull(41).state, 'open');
  assert.ok(github.calls().includes(`GET /pulls?state=open&head=${encodeURIComponent(`example:${fix.branch}`)}`));
  assert.ok(!writes(github).some(call => call.startsWith('DELETE')));
});

test('when GitHub said nothing for certain, the branch of a pull request that may be there stays', async () => {
  let drop = 0;
  let blind = 0;
  const ctx = wrapped(async (github, url, init) => {
    if (blind > 0 && isCall(url, init, 'GET', /\/pulls$/) && new URL(url).searchParams.has('head')) {
      blind -= 1;
      throw new TypeError('fetch failed');
    }
    if (drop > 0 && isCall(url, init, 'POST', /\/pulls$/)) {
      drop -= 1;
      throw new TypeError('fetch failed');
    }
    return github.fetchImpl(url, init);
  });
  const { github, fixes } = ctx;
  // A gateway in between gave up, and no open pull request has that head.
  github.fail('POST', /\/pulls$/, 504, 'Gateway Timeout');
  await refused(raiseOne(fixes), 504, /GitHub answered 504: Gateway Timeout/);
  assert.ok(github.branches.has(branchOf('podinfo-oom', 'podinfo/oom')));
  // GitHub asked to slow down, or a connection that dropped before any answer.
  github.fail('POST', /\/pulls$/, 429, 'Too Many Requests');
  await refused(proposeOne(fixes), 429, /Too Many Requests/);
  assert.ok(github.branches.has(branchOf('podinfo-replicas', 'podinfo/replicas')));
  github.fail('POST', /\/pulls$/, 408, 'Request Timeout');
  await refused(raiseOne(fixes, { key: 'podinfo/late' }), 408, /Request Timeout/);
  assert.ok(github.branches.has(branchOf('podinfo-late', 'podinfo/late')));
  drop = 1;
  blind = 1;
  await assert.rejects(raiseOne(fixes, { key: 'podinfo/third' }), /fetch failed/);
  assert.ok(github.branches.has(branchOf('podinfo-third', 'podinfo/third')));
  assert.equal(github.pulls.length, 0);
  assert.ok(!writes(github).some(call => call.startsWith('DELETE')));
});

test('a pull request is taken up only when it is the one on the new branch', async () => {
  // A GitHub that ignored the head it was asked for would list every open pull request.
  let drop = 0;
  const ctx = wrapped(async (github, url, init) => {
    const asked = new URL(url);
    if (drop > 0 && isCall(url, init, 'POST', /\/pulls$/)) {
      drop -= 1;
      throw new TypeError('fetch failed');
    }
    if (isCall(url, init, 'GET', /\/pulls$/) && asked.searchParams.has('head')) {
      asked.searchParams.delete('head');
      return github.fetchImpl(asked.toString(), init);
    }
    return github.fetchImpl(url, init);
  }, { maxOpen: 9 });
  const { github, fixes } = ctx;
  const other = await proposeOne(fixes);
  drop = 1;
  await assert.rejects(raiseOne(fixes), /fetch failed/);
  assert.equal(github.pulls.length, 1);
  assert.equal(github.pull(other.number).state, 'open');
  assert.ok(github.branches.has(branchOf('podinfo-oom', 'podinfo/oom')));
});

test('writes asked for at once are taken one after the other, so the counts hold', async () => {
  // Room for one open fix: of two raises asked for together, one is opened.
  const { github, fixes } = setup({ maxOpen: 1 });
  const media = () => fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  const both = await Promise.allSettled([raiseOne(fixes), media()]);
  assert.deepEqual(both.map(one => one.status), ['fulfilled', 'rejected']);
  assert.equal(both[1].reason.status, 409);
  assert.match(both[1].reason.message, /FIXES_MAX_OPEN is 1/);
  assert.equal(github.pulls.length, 1);
  // A write that was refused does not hold up the next.
  github.pull(both[0].value.number).state = 'closed';
  assert.equal((await media()).number, 42);

  // Two for one problem at once: the second finds the first.
  const twins = setup({ maxOpen: 9 });
  const pair = await Promise.allSettled([raiseOne(twins.fixes), raiseOne(twins.fixes)]);
  assert.deepEqual(pair.map(one => one.status), ['fulfilled', 'rejected']);
  assert.match(pair[1].reason.message, /is already open for this problem/);
  assert.equal(twins.github.pulls.length, 1);

  // One merge left for the day: of two asked for together, one is merged.
  const day = setup({ maxPerDay: 1, maxOpen: 9 });
  const a = await raiseOne(day.fixes);
  const b = await day.fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  day.github.check(a.sha);
  day.github.check(b.sha);
  const merges = await Promise.all([day.fixes.merge({ number: a.number, sha: a.sha }), day.fixes.merge({ number: b.number, sha: b.sha })]);
  assert.deepEqual(merges.map(m => (m.merged ? 'merged' : m.why)), ['merged', 'limit']);
  assert.equal(day.github.text('apps/media/deployment.yaml'), deployment('media'));
});

test('a merge this server made counts before GitHub lists it', async () => {
  // GitHub's list of closed pull requests can trail a merge by a moment.
  const ctx = wrapped(async (github, url, init) => {
    if (isCall(url, init, 'GET', /\/pulls$/) && new URL(url).searchParams.get('state') === 'closed') return new Response('[]', { status: 200 });
    return github.fetchImpl(url, init);
  }, { maxPerDay: 1, maxOpen: 9 });
  const { github, fixes, later } = ctx;
  const first = await raiseOne(fixes);
  github.check(first.sha);
  assert.equal((await fixes.merge({ number: first.number, sha: first.sha })).merged, true);
  const next = await fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  github.check(next.sha);
  notMerged(await fixes.merge({ number: next.number, sha: next.sha }), 'limit', new RegExp(`^1 fix was merged in the last 24 hours \\(#${first.number}\\), and FIXES_MAX_PER_DAY is 1\\.$`));
  // A day later it is out of the count.
  later(24.1);
  assert.equal((await fixes.merge({ number: next.number, sha: next.sha })).merged, true);
});

test('main is read once more before the merge: a file of the fix changed there stops it, another file does not', async () => {
  let armed = null;
  let looks = 0;
  const ctx = wrapped(async (github, url, init) => {
    // The second look at main in a merge is the last one: the change lands just before it.
    if (armed && isCall(url, init, 'GET', /\/git\/ref\/heads\/main$/) && ++looks === 2) github.write('main', armed);
    return github.fetchImpl(url, init);
  }, { maxOpen: 9 });
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  armed = { 'apps/podinfo/deployment.yaml': DEPLOY.replace('replicas: 1', 'replicas: 3') };
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'not-clean', /^main changed apps\/podinfo\/deployment\.yaml while #41 was being judged, so the fix has to be written again\.$/);
  assert.equal(github.pull(41).state, 'open');
  // A change elsewhere on main in that moment is no reason to wait.
  const other = await fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  github.check(other.sha);
  looks = 0;
  armed = { 'README.md': '# gitops, again\n' };
  assert.equal((await fixes.merge({ number: other.number, sha: other.sha })).merged, true);
  assert.equal(github.text('README.md', 'main'), '# gitops, again\n');
});

test('the checks are read once more before the merge: one that failed or began again meanwhile stops it', async () => {
  for (const [run, why, said] of [
    [{ name: 'late', conclusion: 'failure' }, 'red', /failed: late \(failure\)\.$/],
    [{ name: 'late', status: 'in_progress', conclusion: null }, 'pending', /are still running: late/],
  ]) {
    let head = null;
    let reads = 0;
    const ctx = wrapped(async (github, url, init) => {
      // The second read of the fix's checks is the last look: the check changes just before it.
      if (head && isCall(url, init, 'GET', new RegExp(`/commits/${head}/check-runs$`)) && ++reads === 2) github.check(head, run);
      return github.fetchImpl(url, init);
    });
    const fix = await raiseOne(ctx.fixes);
    ctx.github.check(fix.sha);
    head = fix.sha;
    const answer = await ctx.fixes.merge({ number: fix.number, sha: fix.sha });
    notMerged(answer, why, said);
    assert.equal(reads, 2);
    assert.equal(ctx.github.pull(fix.number).state, 'open');
    assert.equal(ctx.github.branches.get('main'), ctx.main);
  }
});

test('a pull request whose line under the fix changed while it was judged is not merged', async () => {
  for (const [i, edit] of [body => body.replace(mark('podinfo/oom'), mark('other/key')), body => body.replace(mark('podinfo/oom'), mark('podinfo/oom', 7)), body => body.replace(mark('podinfo/oom'), '')].entries()) {
    let looks = 0;
    const ctx = wrapped(async (github, url, init) => {
      const res = await github.fetchImpl(url, init);
      if (isCall(url, init, 'GET', /\/pulls\/41$/) && ++looks === 1) github.pull(41).body = edit(github.pull(41).body);
      return res;
    });
    const fix = await raiseOne(ctx.fixes);
    ctx.github.check(fix.sha);
    notMerged(await ctx.fixes.merge({ number: fix.number, sha: fix.sha }), 'moved', /^#41 changed while it was being judged\.$/, String(i));
    assert.equal(ctx.github.branches.get('main'), ctx.main);
  }
});

test('a fix that touches two folders is not merged, even when both are free', async () => {
  const { github, fixes, main } = setup();
  const fix = handFix(github, { 'apps/podinfo/deployment.yaml': RAISED, 'apps/media/deployment.yaml': deployment('media').replace('memory: 64Mi ', 'memory: 128Mi ') }, { head: `${PREFIX}two-folders` });
  notMerged(await fixes.merge(fix), 'not-free-folder', /^#41 changes files in 2 folders \((?:media, podinfo|podinfo, media)\), and a fix stays in one\.$/);
  assert.equal(github.branches.get('main'), main);
});

test('a merge whose answer is lost is read back, and counted however the answer went', async () => {
  // GitHub merged, and its answer did not come.
  let lose = 1;
  const merged = wrapped(async (github, url, init) => {
    const res = await github.fetchImpl(url, init);
    if (lose > 0 && isCall(url, init, 'PUT', /\/pulls\/41\/merge$/)) {
      lose -= 1;
      return new Response('{"message":"Bad Gateway"}', { status: 502 });
    }
    return res;
  }, { maxPerDay: 1, maxOpen: 9 });
  const fix = await raiseOne(merged.fixes);
  merged.github.check(fix.sha);
  const done = await merged.fixes.merge({ number: fix.number, sha: fix.sha });
  assert.deepEqual(done, { merged: true, number: 41, sha: merged.github.branches.get('main') });

  // Neither the merge nor the look after it got through: the merge counts
  // until the pull request is seen open again.
  let blind = false;
  let afterPut = false;
  const unsure = wrapped(async (github, url, init) => {
    if (blind && isCall(url, init, 'PUT', /\/pulls\/41\/merge$/)) {
      blind = false;
      afterPut = true;
      throw new TypeError('fetch failed');
    }
    if (afterPut && isCall(url, init, 'GET', /\/pulls\/41$/)) {
      afterPut = false;
      throw new TypeError('fetch failed');
    }
    // The list of closed pull requests trails: it shows none.
    if (isCall(url, init, 'GET', /\/pulls$/) && new URL(url).searchParams.get('state') === 'closed') return new Response('[]', { status: 200 });
    return github.fetchImpl(url, init);
  }, { maxPerDay: 1, maxOpen: 9 });
  const first = await raiseOne(unsure.fixes);
  const second = await unsure.fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  unsure.github.check(first.sha);
  unsure.github.check(second.sha);
  blind = true;
  await assert.rejects(unsure.fixes.merge({ number: first.number, sha: first.sha }), /fetch failed/);
  assert.equal(unsure.github.pull(first.number).state, 'open');
  notMerged(await unsure.fixes.merge({ number: second.number, sha: second.sha }), 'limit', /^1 fix was merged in the last 24 hours \(#41\), and FIXES_MAX_PER_DAY is 1\.$/);
  // Asked again, #41 is open: it was not merged, and the slot is its own again.
  assert.equal((await unsure.fixes.merge({ number: first.number, sha: first.sha })).merged, true);
  notMerged(await unsure.fixes.merge({ number: second.number, sha: second.sha }), 'limit', /\(#41\)/);
});

test('a fix found merged when it is asked for is counted, also by a server that did not merge it', async () => {
  const ctx = setup({ maxPerDay: 1, maxOpen: 9 });
  const fix = await raiseOne(ctx.fixes);
  ctx.github.merge(ctx.github.pull(fix.number));
  const other = await ctx.fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  ctx.github.check(other.sha);
  // Another process, whose list of closed pull requests trails.
  const fresh = createFixes({
    repo: REPO,
    path: 'apps',
    folders: 'podinfo, backup',
    freeFolders: 'podinfo,media',
    maxPerDay: 1,
    maxOpen: 9,
    token: 'ghs-secret',
    now: () => new Date('2026-11-02T10:05:00Z'),
    pause: async () => {},
    fetchImpl: async (url, init = {}) => (isCall(url, init, 'GET', /\/pulls$/) && new URL(url).searchParams.get('state') === 'closed'
      ? new Response('[]', { status: 200 })
      : ctx.github.fetchImpl(url, init)),
  });
  await refused(fresh.merge({ number: fix.number, sha: fix.sha }), 409, /is merged already/);
  notMerged(await fresh.merge({ number: other.number, sha: other.sha }), 'limit', new RegExp(`\\(#${fix.number}\\)`));
});

test('an answer about checks that is not a list is an error, not an empty list', async () => {
  for (const [path, answer, why] of [
    [/\/check-runs$/, '{"total_count":1}', /GitHub's answer to .*\/check-runs is not a list/],
    [/\/check-runs$/, '', /GitHub's answer to .*\/check-runs is not a list/],
    [/\/status$/, '{"state":"success","total_count":0}', /GitHub's answer to the statuses of [0-9a-f]{40} is not a list/],
  ]) {
    const ctx = wrapped(async (github, url, init) => (isCall(url, init, 'GET', path) ? new Response(answer, { status: 200 }) : github.fetchImpl(url, init)));
    const fix = await raiseOne(ctx.fixes);
    ctx.github.status(fix.sha);
    await refused(ctx.fixes.merge({ number: fix.number, sha: fix.sha }), 502, why);
    assert.equal(ctx.github.branches.get('main'), ctx.main);
  }
});

test('a raise that would make a manifest larger than ämtli reads is not opened', async () => {
  const exact = deployment('big');
  const padded = `${exact}#${'x'.repeat(64 * 1024 - Buffer.byteLength(exact) - 2)}\n`;
  assert.equal(Buffer.byteLength(padded), 64 * 1024);
  const { github, fixes } = setup({ files: { 'apps/podinfo/big.yaml': padded } });
  const from = github.calls().length;
  await refused(fixes.raise({ ...WORDS, key: 'big/oom', changes: [change({ path: 'podinfo/big.yaml', name: 'big' })] }), 400, /^podinfo\/big\.yaml would be 65537 bytes after the raise, and a manifest here is at most 65536$/);
  assert.deepEqual(writes(github, from), []);
  // fixes_find does not offer what would not fit, and offers what keeps the length.
  const [doc] = (await fixes.find({ folder: 'podinfo', kind: 'Deployment', name: 'big' })).found;
  const knob = at => doc.knobs.find(k => k.at === at);
  assert.equal(knob(`${APP}.resources.limits.memory`).upTo, null);
  assert.equal(knob(`${APP}.livenessProbe.timeoutSeconds`).upTo, '2');
  // A raise that keeps the length fits, at the limit itself.
  const fix = await fixes.raise({ ...WORDS, key: 'big/slow', changes: [change({ path: 'podinfo/big.yaml', name: 'big', at: `${APP}.livenessProbe.timeoutSeconds`, to: '2' })] });
  assert.equal(Buffer.byteLength(github.text('apps/podinfo/big.yaml', fix.branch)), 64 * 1024);
  // The same file a byte shorter has room for the longer number.
  const roomy = setup({ files: { 'apps/podinfo/big.yaml': padded.replace('x\n', '\n') } });
  const [shorter] = (await roomy.fixes.find({ folder: 'podinfo', kind: 'Deployment', name: 'big' })).found;
  assert.equal(shorter.knobs.find(k => k.at === `${APP}.resources.limits.memory`).upTo, '128Mi');
});

test('a folder where values are not raised offers none to raise', async () => {
  const { fixes } = setup();
  const { found } = await fixes.find({ folder: 'backup', kind: 'CronJob', name: 'backup' });
  assert.equal(found.length, 1);
  assert.equal(found[0].held, 'backup is not one of FIXES_FREE_FOLDERS, where values are raised');
  assert.ok(found[0].knobs.length > 0);
  assert.ok(found[0].knobs.every(knob => knob.upTo === null));
});

test('fixes_merge says it changes what is there; the tools that open pull requests only add', () => {
  const tools = Object.fromEntries(fixTools({}).map(tool => [tool.name, tool.annotations]));
  assert.equal(tools.fixes_merge.destructiveHint, true);
  for (const name of ['fixes_propose', 'fixes_raise', 'fixes_revert']) assert.equal(tools[name].destructiveHint, false, name);
  assert.equal(tools.fixes_merge.readOnlyHint, false);
});

test('a pull request pointed at another branch while it was judged is not merged', async () => {
  let looks = 0;
  const ctx = wrapped(async (github, url, init) => {
    const res = await github.fetchImpl(url, init);
    // Someone with write access points it at another branch after the first look.
    if (isCall(url, init, 'GET', /\/pulls\/41$/) && ++looks === 1) github.pull(41).base = 'release';
    return res;
  });
  const { github, fixes, main } = ctx;
  github.branches.set('release', main);
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'moved', /^#41 changed while it was being judged\.$/);
  assert.equal(github.branches.get('release'), main);
  assert.equal(github.branches.get('main'), main);
  assert.equal(github.pull(41).state, 'open');
});

test('the open fixes: only pull requests on a fix branch of this repository', async () => {
  const { github, fixes } = setup({ maxPerDay: 9 });
  const merged = await raiseOne(fixes);
  github.check(merged.sha);
  await fixes.merge({ number: merged.number, sha: merged.sha });
  const back = await fixes.revert({ number: merged.number });
  const proposal = await proposeOne(fixes);
  // Not fixes: another branch, a fork that borrows the prefix, a closed one.
  github.write('feature/x', { 'README.md': '# more\n' });
  github.open({ head: 'feature/x', body: mark('podinfo/replicas') });
  github.write('aemtli-fix/from-a-fork', { 'README.md': '# fork\n' });
  github.open({ head: 'aemtli-fix/from-a-fork', fork: 'stranger/gitops', body: mark('stranger') });
  const closed = handFix(github, { 'README.md': '# closed\n' }, { head: `${PREFIX}closed` });
  github.pull(closed.number).state = 'closed';
  // A fix whose line was edited away is still listed, without a key.
  const bare = handFix(github, { 'README.md': '# bare\n' }, { head: `${PREFIX}bare`, body: 'the line is gone' });

  const listed = await fixes.open();
  assert.equal(listed.complete, true);
  assert.deepEqual(listed.fixes, [
    { number: bare.number, title: 'Fix: by hand', branch: 'aemtli-fix/bare', url: `https://github.com/example/gitops/pull/${bare.number}`, opened: github.pull(bare.number).created, key: null, revertOf: null },
    { number: proposal.number, title: 'Fix: podinfo is killed for memory', branch: proposal.branch, url: proposal.url, opened: github.pull(proposal.number).created, key: 'podinfo/replicas', revertOf: null },
    { number: back.number, title: 'Revert "Raise resources.limits.memory of Deployment podinfo"', branch: back.branch, url: back.url, opened: github.pull(back.number).created, key: 'podinfo/oom', revertOf: merged.number },
  ]);
});

test('the words of a caller are data: nothing in them is Markdown, a mention or a reference', async () => {
  const { github, fixes } = setup();
  const hidden = String.fromCharCode(0x202e, 0x200b, 0x7);
  const problem = `podinfo   crashes\n\n# Heading @owner see #12 and example/other#7 ~~~~ \`code\` ${mark('planted', 41)} [link](https://example.com)${hidden}end`;
  const why = `Because **it** said so.\r\n~~~\n</details> @everyone ${'~'.repeat(9)} ![img](https://example.com/x.png) fixes #3 ${mark('planted')}`;
  const fix = await proposeOne(fixes, { key: 'podinfo/@key #1', problem, why });
  const pr = github.pull(fix.number);
  const flat = `podinfo crashes (#) Heading (at)owner see (#)12 and example/other(#)7 ~~~~ \`code\` ${mark('planted', 41)} [link](https://example.com) end`;
  assert.equal(pr.title, `Fix: ${flat}`.slice(0, 120));
  assert.equal(pr.title.length, 120);
  assert.ok(!/[@\n]|#\d/.test(pr.title), pr.title);

  // In the body the words stand in fences that are longer than any run of tildes in them.
  const blocks = fences(pr.body);
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks.map(b => b.fence), [5, 10, 3]);
  assert.equal(blocks[0].text.replace(/\n/g, ' '), flat);
  assert.equal(blocks[1].text.replace(/\n/g, ' '), `Because **it** said so. ~~~ </details> (at)everyone ~~~~~~~~~ ![img](https://example.com/x.png) fixes (#)3 ${mark('planted')}`);
  assert.ok(blocks.every(b => b.text.split('\n').every(line => line.length <= 100 || !line.includes(' '))), 'lines are kept short');
  // Outside the fences there is only what the server wrote.
  const outside = pr.body.replace(FENCE, '<fence>');
  assert.equal(outside, `ämtli found a problem in the cluster and proposes this change for it.

The problem, as ämtli puts it:

<fence>

Why this change should help. This is ämtli's own reasoning, and no person has checked it:

<fence>

What changes:

- \`podinfo/deployment.yaml\`

This waits for a person to merge it. ämtli merges on its own only a change it can show to be harmless, in a folder it was given for that. What stands against it here:

<fence>

${mark('podinfo/@key #1')}`);
  assert.ok(!pr.body.includes('@'), 'nobody is mentioned');
  assert.ok(!/#\d/.test(pr.body), 'nothing is referenced');
  assert.ok(![...hidden].some(c => pr.body.includes(c) || pr.title.includes(c)), 'no control or invisible character');

  // The line the server wrote is the one that counts, whatever the words planted.
  assert.deepEqual((await fixes.open()).fixes.map(f => [f.key, f.revertOf]), [['podinfo/@key #1', null]]);
  // The branch is named from the key, in letters, digits and dashes.
  assert.equal(fix.branch, branchOf('podinfo-key-1', 'podinfo/@key #1'));
  // The commit says nothing of the caller's: GitHub acts on what a commit says.
  const message = github.commit(fix.sha).message;
  assert.equal(message, `Fix podinfo/deployment.yaml

ämtli proposes this for a problem it found in the cluster. What the
problem is, and why this should help, is in the pull request of the
branch ${branchOf('podinfo-key-1', 'podinfo/@key #1')}.

podinfo/deployment.yaml`);
});

test('the name of a document goes into a title and a commit as plain letters', async () => {
  // A name Kubernetes would not take, in a file that holds it all the same.
  const NAME = '@owner closes #7 [skip ci]';
  const odd = deployment('odd').replace('name: odd', `name: "${NAME}"`);
  const { github, fixes } = setup({ files: { 'apps/podinfo/odd.yaml': odd } });
  const fix = await fixes.raise({ ...WORDS, changes: [{ path: 'podinfo/odd.yaml', kind: 'Deployment', name: NAME, at: LIMIT, to: '128Mi' }] });
  const title = 'Raise resources.limits.memory of Deployment _owner_closes__7__skip_ci_';
  assert.equal(github.pull(fix.number).title, title);
  const { message } = github.commit(fix.sha);
  assert.equal(message.split('\n')[0], title);
  // Nothing GitHub acts on: no mention, no reference to an issue, no word to skip the checks.
  for (const sign of ['@', '#', '[skip', 'skip ci', 'closes #']) assert.equal(message.includes(sign), false, `the commit message holds no ${sign}`);
  assert.equal(github.pull(fix.number).body.includes(NAME), false, 'and the description does not name the document at all');
  // A name longer than a label is cut.
  const long = 'n'.repeat(80);
  const longer = setup({ files: { 'apps/podinfo/long.yaml': deployment('long').replace('name: long', `name: ${long}`) } });
  const cut = await longer.fixes.raise({ ...WORDS, changes: [{ path: 'podinfo/long.yaml', kind: 'Deployment', name: long, at: LIMIT, to: '128Mi' }] });
  assert.equal(longer.github.pull(cut.number).title, `Raise resources.limits.memory of Deployment ${'n'.repeat(63)}`);
});

test('long words are cut, and a key becomes a branch name whatever it holds', async () => {
  const { github, fixes } = setup({ maxOpen: 9 });
  const long = await proposeOne(fixes, { key: 'k'.repeat(200), problem: `${'p'.repeat(299)}äö`, why: 'w '.repeat(1500) });
  const pr = github.pull(long.number);
  assert.equal(pr.title, `Fix: ${'p'.repeat(115)}`);
  const [problem, why] = fences(pr.body);
  assert.equal(problem.text, `${'p'.repeat(299)}ä`, 'a problem is at most 300 characters');
  assert.equal(why.text.replace(/\n/g, ' '), 'w '.repeat(1000).trim(), 'a reason is at most 2000 characters, and does not end in a space');
  assert.ok(why.text.split('\n').every(line => line.length <= 100));
  assert.equal(long.branch, branchOf('k'.repeat(40), 'k'.repeat(200)));
  // A cut never goes through the middle of a character.
  const faces = await proposeOne(fixes, { key: 'faces', problem: '😀'.repeat(200) });
  assert.equal(github.pull(faces.number).title, `Fix: ${'😀'.repeat(115)}`);
  assert.ok(github.pull(faces.number).title.isWellFormed());
  // Keys that share no letter with a branch name, and one that is only dashes.
  assert.equal((await proposeOne(fixes, { key: '../../etc' })).branch, branchOf('etc', '../../etc'));
  assert.equal((await proposeOne(fixes, { key: '*** !!!' })).branch, branchOf('fix', '*** !!!'));
  assert.equal((await proposeOne(fixes, { key: 'Pod Info: ÖOM / Killed' })).branch, branchOf('pod-info-om-killed', 'Pod Info: ÖOM / Killed'));
  assert.equal((await proposeOne(fixes, { key: `${'a'.repeat(39)}--b` })).branch, branchOf('a'.repeat(39), `${'a'.repeat(39)}--b`));
  // What comes back from GitHub is the key as it was given.
  assert.deepEqual((await fixes.open()).fixes.map(f => f.key).sort(), ['*** !!!', '../../etc', 'Pod Info: ÖOM / Killed', `${'a'.repeat(39)}--b`, 'faces', 'k'.repeat(200)].sort());
});

test('what the server writes into git is English, names ämtli, and does not say what it is not', async () => {
  const { github, fixes } = setup({ maxPerDay: 9 });
  const raise = await raiseOne(fixes);
  github.check(raise.sha);
  await fixes.merge({ number: raise.number, sha: raise.sha });
  const back = await fixes.revert({ number: raise.number });
  const proposal = await proposeOne(fixes);
  const held = await fixes.propose({ ...WORDS, key: 'backup/slow', files: [{ path: 'backup/cronjob.yaml', text: CRON.replace('memory: 256Mi', 'memory: 512Mi') }] });
  for (const fix of [raise, back, proposal, held]) {
    const pr = github.pull(fix.number);
    const written = [pr.title, pr.body, github.commit(fix.sha).message, fix.branch];
    for (const text of written) assert.ok(!/\b(AI|LLM|model|agent|bot|assistant|generated|automated)\b/i.test(text), text);
    assert.match(pr.body, /ämtli/);
    assert.match(github.commit(fix.sha).message, /ämtli/);
    assert.match(fix.branch, /^aemtli-fix\/[a-z0-9-]+-20261102T100000Z$/);
    assert.ok(pr.title.length <= 120);
    // A commit message holds nothing of the caller's.
    for (const word of ['killed', 'OOMKilled', 'three times']) assert.ok(!github.commit(fix.sha).message.includes(word), word);
  }
});

test('a title is cut to 120 characters, also for a revert', async () => {
  const { github, fixes } = setup();
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  await fixes.merge({ number: fix.number, sha: fix.sha });
  // The title a person may have given the fix since is data like any other.
  github.pull(fix.number).title = `Fix: @owner #12\n${'t'.repeat(200)}`;
  const back = await fixes.revert({ number: fix.number });
  const title = github.pull(back.number).title;
  assert.equal(title, `Revert "Fix: (at)owner (#)12 ${'t'.repeat(90)}"`);
  assert.equal(title.length, 120);
  assert.equal(github.commit(back.sha).message.split('\n')[0], `Revert #${fix.number}: podinfo/deployment.yaml`);
});

test('a raise whose checks are green is merged by rebase, and its branch is taken away', async () => {
  const ctx = setup();
  const { github, fixes, main } = ctx;
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  github.status(fix.sha);
  const from = github.seen.length;
  const merged = await fixes.merge({ number: fix.number, sha: fix.sha });
  assert.deepEqual(merged, { merged: true, number: fix.number, sha: github.branches.get('main') });
  assert.notEqual(merged.sha, main);
  assert.notEqual(merged.sha, fix.sha, 'a rebase lands a commit of its own');
  assert.deepEqual(github.commit(merged.sha).parents, [main]);
  assert.equal(github.text('apps/podinfo/deployment.yaml'), RAISED);
  assert.deepEqual(github.changedBetween(main, merged.sha), ['apps/podinfo/deployment.yaml']);
  assert.equal(github.branches.has(fix.branch), false);
  assert.deepEqual(writes(github, from), [`PUT /pulls/${fix.number}/merge`, `DELETE /git/refs/heads/${encodeURIComponent(branchOf('podinfo-oom', 'podinfo/oom'))}`]);
  assert.deepEqual(github.seen.find(call => call.method === 'PUT').body, { sha: fix.sha, merge_method: 'rebase' });
  assert.equal(github.pull(fix.number).state, 'closed');
  assert.deepEqual(ctx.pauses, [], 'a pull request GitHub calls clean is not waited for');
  // A second call finds it merged, and says so instead of merging twice.
  await refused(fixes.merge({ number: fix.number, sha: fix.sha }), 409, /#41 is merged already/);
});

test('a branch that cannot be taken away does not undo the merge', async () => {
  const { github, fixes } = setup();
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  github.fail('DELETE', /\/git\/refs\//, 500, 'cannot delete');
  assert.deepEqual(await fixes.merge({ number: fix.number, sha: fix.sha }), { merged: true, number: fix.number, sha: github.branches.get('main') });
  assert.equal(github.branches.has(fix.branch), true);
});

test('a merge is refused outright for wrong input, and for a pull request that is no open fix', async () => {
  const ctx = setup();
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  for (const number of [undefined, null, '41', 41.5, 0, -1, Number.NaN]) await refused(fixes.merge({ number, sha: fix.sha }), 400, /is not a pull request number/);
  for (const sha of [undefined, '', 'main', fix.sha.slice(0, 39), `${fix.sha}0`, fix.sha.toUpperCase(), `${fix.sha.slice(0, 39)}g`]) await refused(fixes.merge({ number: fix.number, sha }), 400, /is not a full commit sha \(40 hex characters\)/);
  await refused(fixes.merge(), 400, /is not a pull request number/);
  await refused(fixes.merge({ number: 999, sha: fix.sha }), 404, /GitHub answered 404/);

  // The same harmless change, on a branch that is not a fix branch.
  const other = github.write('feature/raise', { 'apps/podinfo/deployment.yaml': RAISED });
  const plain = github.open({ head: 'feature/raise', body: mark('podinfo/oom') });
  github.check(other);
  await refused(fixes.merge({ number: plain.number, sha: other }), 409, /#42 is not a fix of ämtli's: its branch does not begin with aemtli-fix\/, or it comes from a fork/);
  for (const head of ['aemtli-fixes/x', 'x/aemtli-fix/y', 'Aemtli-fix/x', 'aemtli-fix']) {
    const sha = github.write(head, { 'apps/podinfo/deployment.yaml': RAISED });
    const pr = github.open({ head, body: mark('podinfo/oom') });
    github.check(sha);
    await refused(fixes.merge({ number: pr.number, sha }), 409, /is not a fix of ämtli's/);
  }
  // From a fork, under a branch name that borrows the prefix.
  const forked = github.write('aemtli-fix/from-a-fork', { 'apps/podinfo/deployment.yaml': RAISED });
  const fork = github.open({ head: 'aemtli-fix/from-a-fork', fork: 'stranger/gitops', body: mark('podinfo/oom') });
  github.check(forked);
  await refused(fixes.merge({ number: fork.number, sha: forked }), 409, /is not a fix of ämtli's/);
  // A fork that was deleted has no repository at all.
  const gone = github.fetchImpl;
  const orphaned = createFixes({
    repo: REPO, path: 'apps', freeFolders: 'podinfo', token: 't',
    fetchImpl: async (url, init) => {
      const res = await gone(url, init);
      if (!/\/pulls\/\d+$/.test(new URL(url).pathname)) return res;
      const pr = await res.json();
      return new Response(JSON.stringify({ ...pr, head: { ...pr.head, repo: null } }), { status: res.status });
    },
  });
  await refused(orphaned.merge({ number: fix.number, sha: fix.sha }), 409, /is not a fix of ämtli's/);
  // Closed without a merge.
  const closed = handFix(github, { 'apps/podinfo/deployment.yaml': RAISED }, { head: `${PREFIX}closed` });
  github.pull(closed.number).state = 'closed';
  await refused(fixes.merge(closed), 409, /is closed already/);
  untouched(ctx);
});

test('the name of the repository is not a matter of capitals', async () => {
  // GitHub takes the name in any case, and answers with it as its owner wrote it.
  const github = fakeGitHub({ repo: 'Example/GitOps', files: FILES });
  const fixes = createFixes({
    repo: 'example/gitops', path: 'apps', freeFolders: 'podinfo', token: 't', pause: async () => {},
    fetchImpl: (url, init) => github.fetchImpl(url.replace('/repos/example/gitops', '/repos/Example/GitOps'), init),
  });
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  assert.deepEqual((await fixes.open()).fixes.map(f => f.number), [fix.number]);
  assert.equal((await fixes.merge({ number: fix.number, sha: fix.sha })).merged, true);
});

test('moved: the head is not the commit that was asked for, and that is said before anything else', async () => {
  const ctx = setup();
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  // Someone pushed more onto the branch, the checks on it failed, and it is a draft.
  const pushed = github.write(fix.branch, { 'apps/podinfo/deployment.yaml': RAISED.replace('replicas: 1', 'replicas: 9') });
  github.check(pushed, { conclusion: 'failure' });
  github.pull(fix.number).draft = true;
  github.check(fix.sha);
  const from = github.seen.length;
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'moved', new RegExp(`^#41 moved: its head is ${pushed} now, and the merge was asked for ${fix.sha}\\.$`));
  assert.deepEqual(github.calls(from), [`GET /pulls/${fix.number}`], 'nothing else is looked at');
  untouched(ctx);
});

test('pending: while a check is still to come, whatever else is true of the pull request', async () => {
  const ctx = setup();
  const { github, fixes } = ctx;
  // A change that is not harmless, in a folder that is not free, as a draft.
  const fix = handFix(github, { 'apps/vault/deployment.yaml': deployment('vault').replace('replicas: 1', 'replicas: 9') }, { green: false, draft: true });
  notMerged(await fixes.merge(fix), 'pending', new RegExp(`^no check has reported on ${fix.sha} yet\\.$`));
  github.check(fix.sha, { name: 'validate', status: 'in_progress', conclusion: null });
  notMerged(await fixes.merge(fix), 'pending', new RegExp(`^checks on ${fix.sha} are still running: validate\\.$`));
  github.check(fix.sha, { name: 'lint', status: 'queued', conclusion: null });
  github.status(fix.sha, { context: 'ci/deploy', state: 'pending' });
  notMerged(await fixes.merge(fix), 'pending', /are still running: validate, lint, ci\/deploy\.$/);
  assert.ok(!github.calls().some(call => call.includes('/git/')), 'the change is not even read');
  untouched(ctx);
});

test('red: a check that failed is told at once, while others still run', async () => {
  const ctx = setup({ maxOpen: 9 });
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  github.check(fix.sha, { name: 'validate', status: 'in_progress', conclusion: null });
  github.status(fix.sha, { context: 'ci/deploy', state: 'pending' });
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'pending', /are still running: validate, ci\/deploy\.$/);
  github.check(fix.sha, { name: 'policy', conclusion: 'failure' });
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'red', new RegExp(`^checks on ${fix.sha} failed: policy \\(failure\\)\\.$`));
  // The same where more checks reported than can be read: one that failed was read.
  const other = await fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  github.check(other.sha, { name: 'policy', conclusion: 'timed_out' });
  for (let i = 0; i < 500; i += 1) github.check(other.sha, { name: `check-${i}` });
  notMerged(await fixes.merge({ number: other.number, sha: other.sha }), 'red', new RegExp(`^checks on ${other.sha} failed: policy \\(timed_out\\)\\.$`));
  untouched(ctx);
});

test('pending: checks that were not all read are not called green', async () => {
  const ctx = setup({ maxOpen: 9 });
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  for (let i = 0; i < 500; i += 1) github.check(fix.sha, { name: `check-${i}` });
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'pending', new RegExp(`^more checks reported on ${fix.sha} than can be read here\\.$`));
  // The same for commit statuses, which come a page at a time as well.
  const other = await fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  github.check(other.sha);
  for (let i = 0; i < 501; i += 1) github.status(other.sha, { context: `status-${i}` });
  notMerged(await fixes.merge({ number: other.number, sha: other.sha }), 'pending', /more checks reported on .* than can be read here\.$/);
  untouched(ctx);
  // With every one of 499 checks and 250 statuses read, it is merged.
  const third = await fixes.raise({ ...WORDS, key: 'podinfo/slow', changes: [change({ at: `${APP}.livenessProbe.timeoutSeconds`, to: '2' })] });
  for (let i = 0; i < 499; i += 1) github.check(third.sha, { name: `check-${i}` });
  for (let i = 0; i < 250; i += 1) github.status(third.sha, { context: `status-${i}` });
  assert.equal((await fixes.merge({ number: third.number, sha: third.sha })).merged, true);
});

test('red: a check failed, or none of them passed', async () => {
  const ctx = setup({ maxOpen: 9 });
  const { github, fixes } = ctx;
  const each = [
    [sha => github.check(sha, { name: 'validate', conclusion: 'failure' }), /^checks on [0-9a-f]{40} failed: validate \(failure\)\.$/],
    [sha => { github.check(sha); github.check(sha, { name: 'lint', conclusion: 'cancelled' }); }, /failed: lint \(cancelled\)\.$/],
    [sha => { github.check(sha); github.check(sha, { name: 'slow', conclusion: 'timed_out' }); }, /failed: slow \(timed_out\)\.$/],
    [sha => { github.check(sha); github.check(sha, { name: 'gate', conclusion: 'action_required' }); }, /failed: gate \(action_required\)\.$/],
    [sha => { github.check(sha); github.status(sha, { context: 'ci/deploy', state: 'failure' }); }, /failed: ci\/deploy \(failure\)\.$/],
    [sha => { github.check(sha); github.status(sha, { context: 'ci/deploy', state: 'error' }); }, /failed: ci\/deploy \(error\)\.$/],
    // Skipped by all: tested by nothing, and waiting does not change that.
    [sha => { github.check(sha, { conclusion: 'skipped' }); github.check(sha, { name: 'other', conclusion: 'neutral' }); }, /^no check on [0-9a-f]{40} passed: every one was skipped\.$/],
  ];
  for (const [i, [report, detail]] of each.entries()) {
    const fix = await raiseOne(fixes, { key: `podinfo/red-${i}` });
    report(fix.sha);
    notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'red', detail);
  }
  untouched(ctx);
  // Red is said before the state of the pull request and before the change is read.
  const fix = handFix(github, { 'apps/vault/deployment.yaml': deployment('vault').replace('replicas: 1', 'replicas: 9') }, { green: false, draft: true });
  github.check(fix.sha, { conclusion: 'failure' });
  const from = github.seen.length;
  notMerged(await fixes.merge(fix), 'red', /failed: validate \(failure\)/);
  assert.ok(!github.calls(from).some(call => call.includes('/git/')));
  // A skipped check next to one that passed is green.
  const fine = await raiseOne(fixes, { key: 'podinfo/fine' });
  github.check(fine.sha);
  github.check(fine.sha, { name: 'optional', conclusion: 'skipped' });
  github.check(fine.sha, { name: 'advice', conclusion: 'neutral' });
  assert.equal((await fixes.merge({ number: fine.number, sha: fine.sha })).merged, true);
});

test('not-clean: a draft, a conflict, and a pull request GitHub has not made up its mind about', async () => {
  const ctx = setup({ maxOpen: 9 });
  const { github, fixes, pauses } = ctx;
  // Before the folder and before the change: a draft outside every free folder says "not-clean".
  const draft = handFix(github, { 'apps/vault/deployment.yaml': deployment('vault').replace('replicas: 1', 'replicas: 9') }, { draft: true });
  notMerged(await fixes.merge(draft), 'not-clean', /^#41 is a draft\.$/);
  assert.deepEqual(pauses, [], 'a draft is not waited for');

  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  const from = github.seen.length;
  github.says(fix.number, { mergeable: false, mergeable_state: 'dirty' });
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'not-clean', /^GitHub does not call #42 clean to merge: it says dirty\.$/);
  assert.deepEqual(pauses, [2000, 2000], 'it was asked twice more, a moment apart');
  assert.equal(github.calls(from).filter(call => call === `GET /pulls/${fix.number}`).length, 3);
  for (const state of ['blocked', 'behind', 'unstable', 'draft', 'unknown']) {
    github.says(fix.number, { mergeable: true, mergeable_state: state });
    notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'not-clean', new RegExp(`it says ${state}\\.$`));
  }
  github.says(fix.number, { mergeable: null, mergeable_state: 'unknown' });
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'not-clean', /^GitHub has not said yet whether #42 can be merged; ask again in a minute\.$/);
  github.says(fix.number, { mergeable: null, mergeable_state: 'clean' });
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'not-clean', /has not said yet/);
  github.says(fix.number, { mergeable: 'true', mergeable_state: 'clean' });
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'not-clean', /has not said yet/);
  untouched(ctx);
  assert.ok(!github.calls(from).some(call => call.includes('/git/')), 'the change is not read for a pull request that cannot be merged');
});

test('GitHub is asked again while it works out whether a pull request can be merged', async () => {
  const ctx = setup({ maxOpen: 9 });
  const { github, fixes, pauses } = ctx;
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  github.says(fix.number, { mergeable: null, mergeable_state: 'unknown' }, { mergeable: true, mergeable_state: 'unstable' }, { mergeable: true, mergeable_state: 'clean' });
  assert.equal((await fixes.merge({ number: fix.number, sha: fix.sha })).merged, true);
  assert.deepEqual(pauses, [2000, 2000]);
  // "has_hooks" is clean too, and needs no second look.
  const hooked = await raiseOne(fixes, { key: 'podinfo/hooks', changes: [change({ at: `${APP}.livenessProbe.timeoutSeconds`, to: '2' })] });
  github.check(hooked.sha);
  github.says(hooked.number, { mergeable: true, mergeable_state: 'has_hooks' });
  assert.equal((await fixes.merge({ number: hooked.number, sha: hooked.sha })).merged, true);
  assert.deepEqual(pauses, [2000, 2000]);
});

test('moved: what changes while GitHub is asked again is not merged', async () => {
  for (const meanwhile of [
    (github, fix) => { github.write(fix.branch, { 'apps/podinfo/deployment.yaml': RAISED.replace('replicas: 1', 'replicas: 9') }); },
    (github, fix) => { github.pull(fix.number).state = 'closed'; },
    (github, fix) => { github.pull(fix.number).base = 'other'; },
  ]) {
    const waits = [];
    const ctx = setup({ pause: async () => { waits.push(1); meanwhile(ctx.github, ctx.fix); } });
    ctx.github.write('other', { 'README.md': '# other\n' });
    ctx.fix = await raiseOne(ctx.fixes);
    ctx.github.check(ctx.fix.sha);
    ctx.github.says(ctx.fix.number, { mergeable: null, mergeable_state: 'unknown' }, { mergeable: true, mergeable_state: 'clean' });
    const main = ctx.github.branches.get('main');
    notMerged(await ctx.fixes.merge({ number: ctx.fix.number, sha: ctx.fix.sha }), 'moved', /^#41 changed while GitHub was working out whether it can be merged\.$/);
    assert.equal(waits.length, 1);
    assert.equal(ctx.github.branches.get('main'), main);
    assert.ok(!ctx.github.calls().some(call => call.startsWith('PUT ')));
  }
});

test('not-clean: the branch changed a file of the fix since the fix was written', async () => {
  const ctx = setup({ maxOpen: 9 });
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  // Another line of the same file: git would merge the two, and what lands
  // would be a file nobody judged. GitHub still calls that clean.
  github.write('main', { 'apps/podinfo/deployment.yaml': DEPLOY.replace('cpu: "1"', 'cpu: "2"') });
  github.says(fix.number, { mergeable: true, mergeable_state: 'clean' });
  const main = github.branches.get('main');
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'not-clean', /^main changed apps\/podinfo\/deployment\.yaml after #41 was written, so the fix has to be written again\.$/);
  assert.equal(github.branches.get('main'), main);
  assert.ok(!github.calls().some(call => call.startsWith('PUT ')));

  // A change elsewhere is no matter: the fix lands on top of it, as it was judged.
  const other = await fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  github.check(other.sha);
  github.write('main', { 'apps/podinfo/service.yaml': SERVICE.replace('9898', '9899'), 'README.md': '# more\n' });
  const merged = await fixes.merge({ number: other.number, sha: other.sha });
  assert.equal(merged.merged, true);
  assert.equal(github.text('apps/media/deployment.yaml'), deployment('media').replace('memory: 64Mi ', 'memory: 128Mi '));
  assert.equal(github.text('apps/podinfo/service.yaml'), SERVICE.replace('9898', '9899'));
  assert.equal(github.text('README.md'), '# more\n');
});

test('not-free-folder: a change outside the folders where ämtli merges on its own', async () => {
  const ctx = setup({ maxOpen: 9 });
  const { github, fixes } = ctx;
  // Harmless by the judge, in a folder where a fix may only be proposed.
  const held = await fixes.propose({ ...WORDS, key: 'backup/slow', files: [{ path: 'backup/cronjob.yaml', text: CRON.replace('memory: 256Mi', 'memory: 512Mi') }] });
  github.check(held.sha);
  notMerged(await fixes.merge({ number: held.number, sha: held.sha }), 'not-free-folder', /^#41 changes apps\/backup\/cronjob\.yaml, and ämtli merges on its own only manifests under apps in media, podinfo, named in plain names and ending in \.yaml or \.yml\.$/);

  const outside = [
    // Said before the judge is asked: a change that is not harmless, where no fix is free.
    { 'apps/backup/cronjob.yaml': CRON.replace('"15 6', '"30 6') },
    { 'apps/vault/deployment.yaml': deployment('vault').replace('memory: 64Mi ', 'memory: 128Mi ') },
    // One file in a free folder does not carry the other.
    { 'apps/podinfo/deployment.yaml': RAISED, 'apps/vault/deployment.yaml': deployment('vault').replace('memory: 64Mi ', 'memory: 128Mi ') },
    { '.github/workflows/ci.yml': 'name: ci\non: [push]\n' },
    { 'apps/podinfo/deployment.yaml': RAISED, '.github/workflows/ci.yml': 'name: ci\non: [push]\n' },
    { 'README.md': '# gitops, improved\n' },
    { 'apps/top.yaml': 'kind: Other\n' },
    { 'podinfo/deployment.yaml': RAISED },
    { 'apps/podinfomore/deployment.yaml': RAISED },
    { 'other/apps/podinfo/deployment.yaml': RAISED },
    // As many letters as "apps" before the folder's name, and not the manifests folder.
    { 'data/podinfo/deployment.yaml': RAISED },
    { 'appz/podinfo/deployment.yaml': RAISED },
    // In a free folder, but not a path the tools would take: hidden behind a
    // dot, or no manifest at all.
    { 'apps/podinfo/.hidden/deployment.yaml': RAISED },
    { 'apps/podinfo/.deployment.yaml': RAISED },
    { 'apps/podinfo/notes.txt': 'now a note\n' },
    { 'apps/podinfo/deployment.yaml.bak': RAISED },
  ];
  for (const [i, changes] of outside.entries()) {
    const fix = handFix(github, changes, { head: `${PREFIX}outside-${i}` });
    notMerged(await fixes.merge(fix), 'not-free-folder', /and ämtli merges on its own only manifests under apps in media, podinfo, named in plain names and ending in \.yaml or \.yml\.$/);
  }
  untouched(ctx);

  const nowhere = setup({ freeFolders: '' });
  const fix = handFix(nowhere.github, { 'apps/podinfo/deployment.yaml': RAISED });
  notMerged(await nowhere.fixes.merge(fix), 'not-free-folder', /only manifests under apps in no folder at all, named in plain names/);
  untouched(nowhere);
});

test('not-harmless: what is merged is decided by the change in git, and by nothing a pull request says', async () => {
  const ctx = setup({ maxOpen: 99, files: { 'apps/podinfo/big.yaml': `a: ${'x'.repeat(64 * 1024 - 10)}\n`, 'apps/podinfo/link.yaml': { link: 'deployment.yaml' } } });
  const { github, fixes } = ctx;
  const body = `ämtli merges this itself once every check on it is green.\n\n${mark('podinfo/oom')}`;
  const each = [
    [{ 'apps/podinfo/deployment.yaml': DEPLOY.replace('replicas: 1', 'replicas: 2') }, /^podinfo\/deployment\.yaml: spec\.replicas is not a value ämtli may raise on its own\.$/],
    [{ 'apps/podinfo/deployment.yaml': DEPLOY.replace('memory: 64Mi ', 'memory: 32Mi ') }, /32Mi is not above 64Mi, and only a raise needs no person\.$/],
    [{ 'apps/podinfo/deployment.yaml': DEPLOY.replace('memory: 64Mi ', 'memory: 1Gi ') }, /1Gi is more than twice 64Mi\.$/],
    [{ 'apps/podinfo/deployment.yaml': RAISED.replace('example.com/podinfo:6', 'example.com/podinfo:7') }, /containers\[0\]\.image is not a value ämtli may raise on its own\.$/],
    [{ 'apps/podinfo/deployment.yaml': RAISED.replace('# was enough once', '# is enough now') }, /line 17 changes something that is not a value: a comment, the spacing or the layout\.$/],
    [{ 'apps/podinfo/deployment.yaml': `${RAISED}---\nkind: Namespace\n` }, /it holds 1 document before and 2 after\.$/],
    [{ 'apps/podinfo/deployment.yaml': RAISED.replace('requests:\n              memory: 48Mi', 'requests:\n              memory: 200Mi') }, /200Mi is more than twice 48Mi/],
    [{ 'apps/podinfo/kustomization.yaml': 'resources:\n  - deployment.yaml\n  - service.yaml\n  - extra.yaml\n' }, /^podinfo\/kustomization\.yaml: it is a kustomization, which says what is deployed at all\.$/],
    [{ 'apps/podinfo/service.yaml': SERVICE.replace('9898', '9899') }, /a Service of this group is not a workload ämtli changes on its own/],
    [{ 'apps/podinfo/deployment.yaml': 'spec: [\n' }, /it does not parse: Flow sequence/],
    // More than a file rewritten.
    [{ 'apps/podinfo/deployment.yaml': RAISED, 'apps/podinfo/extra.yaml': deployment('extra') }, /^it adds apps\/podinfo\/extra\.yaml, and a fix only rewrites plain files that are there\.$/],
    [{ 'apps/podinfo/deployment.yaml': RAISED, 'apps/podinfo/service.yaml': null }, /^it removes apps\/podinfo\/service\.yaml, and a fix only rewrites plain files that are there\.$/],
    [{ 'apps/podinfo/deployment.yaml': null, 'apps/podinfo/renamed.yaml': RAISED }, /^it removes apps\/podinfo\/deployment\.yaml/],
    [{ 'apps/podinfo/deployment.yaml': { text: RAISED, mode: '100755' } }, /^apps\/podinfo\/deployment\.yaml is a link or a program, or becomes one, and a fix only rewrites plain files that are there\.$/],
    [{ 'apps/podinfo/deployment.yaml': { text: DEPLOY, mode: '100755' } }, /is a link or a program, or becomes one/],
    [{ 'apps/podinfo/deployment.yaml': { link: '../vault/deployment.yaml' } }, /is a link or a program, or becomes one/],
    [{ 'apps/podinfo/link.yaml': { link: 'service.yaml' } }, /apps\/podinfo\/link\.yaml is a link or a program, or becomes one/],
    [{ 'apps/podinfo/link.yaml': RAISED }, /is a link or a program, or becomes one/],
    [{ 'apps/podinfo/deployment.yaml': RAISED, 'apps/podinfo/service.yaml': `${SERVICE}# a\n`, 'apps/podinfo/kustomization.yaml': '# b\n', 'apps/podinfo/jobs/cleanup.yaml': '# c\n' }, /^it changes 4 files, and a fix that needs no person changes at most 3\.$/],
    [{ 'apps/podinfo/big.yaml': `a: ${'x'.repeat(64 * 1024)}\n` }, /^podinfo\/big\.yaml is 65540 bytes, and ämtli reads at most 65536\.$/],
    [{ 'apps/podinfo/deployment.yaml': { bytes: Buffer.concat([Buffer.from(RAISED), Buffer.from([0xff])]) } }, /^podinfo\/deployment\.yaml is not text\.$/],
    // What changes nothing but looks like something.
    [{ 'apps/podinfo/deployment.yaml': RAISED.replace('memory: 128Mi ', 'memory: 128Mi  ') }, /changes something that is not a value/],
  ];
  for (const [i, [changes, detail]] of each.entries()) {
    const fix = handFix(github, changes, { head: `${PREFIX}harm-${i}`, key: `harm-${i}`, body });
    notMerged(await fixes.merge(fix), 'not-harmless', detail);
  }
  untouched(ctx);
});

test('a plain Job: its deadline is found, raised and merged, and nothing of its pod is', async () => {
  const JOB_PATH = 'podinfo/job.yaml';
  const JOB = `apiVersion: batch/v1
kind: Job
metadata:
  name: migrate
spec:
  activeDeadlineSeconds: 600
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: example.com/migrate:1
          resources:
            limits:
              memory: 64Mi
`;
  const BIGGER = JOB.replace('memory: 64Mi', 'memory: 128Mi');
  const FIXED = /a Job's pod cannot be changed once the Job exists, and Kubernetes refuses a manifest that tries/;
  const ctx = setup({ maxOpen: 99, files: { [`apps/${JOB_PATH}`]: JOB } });
  const { github, fixes, main } = ctx;
  const job = more => ({ path: JOB_PATH, kind: 'Job', name: 'migrate', ...more });

  // What may be raised in it is the deadline, and that alone.
  assert.deepEqual((await fixes.find({ folder: 'podinfo', kind: 'Job', name: 'migrate' })).found, [{
    path: JOB_PATH,
    index: 0,
    kind: 'Job',
    name: 'migrate',
    namespace: null,
    knobs: [{ at: 'spec.activeDeadlineSeconds', value: '600', upTo: '1200' }],
  }]);
  // A raise of the pod's limit is refused with the reason, and nothing is written.
  await refused(fixes.raise({ ...WORDS, changes: [job({ at: LIMIT, to: '128Mi' })] }), 400, FIXED);
  await refused(fixes.raise({ ...WORDS, changes: [job({ at: 'spec.activeDeadlineSeconds', to: '1200' }), job({ at: LIMIT, to: '128Mi' })] }), 400, FIXED);
  assert.deepEqual(writes(github), []);
  // The same change in a pull request that someone made to look like a raise is not merged.
  const body = `ämtli merges this itself once every check on it is green.\n\n${mark('podinfo/oom')}`;
  const byHand = handFix(github, { [`apps/${JOB_PATH}`]: BIGGER }, { key: 'podinfo/oom', body });
  notMerged(await fixes.merge(byHand), 'not-harmless', /^podinfo\/job\.yaml: spec\.template\.spec\.containers\[0\]\.resources\.limits\.memory: a Job's pod cannot be changed once the Job exists, and Kubernetes refuses a manifest that tries\.$/);
  untouched(ctx);
  // As whole files it is a proposal for a person, and the pull request says what stands against it.
  const proposed = await fixes.propose({ ...WORDS, key: 'podinfo/job-oom', files: [{ path: JOB_PATH, text: BIGGER }] });
  assert.deepEqual([proposed.verdict.harmless, proposed.verdict.free], [false, false], 'free is said only of a harmless change');
  assert.match(proposed.verdict.reasons.join('\n'), FIXED);
  assert.match(github.pull(proposed.number).body, /This waits for a person to merge it\./);
  github.check(proposed.sha);
  notMerged(await fixes.merge(proposed), 'not-harmless', FIXED);
  untouched(ctx);

  // The deadline goes the whole way without a person.
  const longer = await fixes.raise({ ...WORDS, key: 'podinfo/deadline', changes: [job({ at: 'spec.activeDeadlineSeconds', to: '1200' })] });
  assert.deepEqual(longer.verdict, { harmless: true, free: true, changes: [{ path: JOB_PATH, at: 'spec.activeDeadlineSeconds', from: '600', to: '1200' }], reasons: [] });
  assert.equal(github.pull(longer.number).title, 'Raise activeDeadlineSeconds of Job migrate');
  github.check(longer.sha);
  const merged = await fixes.merge(longer);
  assert.equal(merged.merged, true);
  assert.deepEqual(github.changedBetween(main, merged.sha), [`apps/${JOB_PATH}`]);
  assert.equal(github.text(`apps/${JOB_PATH}`), JOB.replace('activeDeadlineSeconds: 600', 'activeDeadlineSeconds: 1200'));
});

test('a pod that sets resources for all its containers: no container\'s own are found to raise, raised or merged', async () => {
  const HELD = /the pod sets resources for all its containers together, and a container's own have to fit under those/;
  const POD = DEPLOY.replace('      terminationGracePeriodSeconds: 30\n', '      terminationGracePeriodSeconds: 30\n      resources:\n        limits:\n          memory: 100Mi\n');
  assert.notEqual(POD, DEPLOY);
  const ctx = setup({ maxOpen: 99, files: { [`apps/${FILE}`]: POD } });
  const { github, fixes } = ctx;

  // The values are listed, and a raise is offered for none of the container's resources.
  const { found } = await fixes.find({ folder: 'podinfo', kind: 'Deployment', name: 'podinfo' });
  assert.deepEqual(found[0].knobs.map(knob => [knob.at.replace('spec.template.spec.', ''), knob.upTo]), [
    ['terminationGracePeriodSeconds', '60'],
    ['containers[0].resources.limits.memory', null],
    ['containers[0].resources.limits.cpu', null],
    ['containers[0].resources.requests.memory', null],
    ['containers[0].resources.requests.cpu', null],
    ['containers[0].livenessProbe.timeoutSeconds', '2'],
    ['containers[0].livenessProbe.failureThreshold', '6'],
  ]);
  // A raise of one is refused with the reason, and nothing is written.
  await refused(fixes.raise({ ...WORDS, changes: [change()] }), 400, HELD);
  assert.deepEqual(writes(github), []);
  // Made by hand to look like a raise, it is not merged: Kubernetes would refuse a limit above the pod's.
  const body = `ämtli merges this itself once every check on it is green.\n\n${mark('podinfo/oom')}`;
  const byHand = handFix(github, { [`apps/${FILE}`]: POD.replace('memory: 64Mi ', 'memory: 128Mi ') }, { key: 'podinfo/oom', body });
  notMerged(await fixes.merge(byHand), 'not-harmless', HELD);
  untouched(ctx);
  // A probe's timing in the same pod goes the whole way.
  const slower = await fixes.raise({ ...WORDS, key: 'podinfo/probe', changes: [change({ at: 'spec.template.spec.containers[0].livenessProbe.timeoutSeconds', to: '2' })] });
  assert.deepEqual([slower.verdict.harmless, slower.verdict.free], [true, true]);
  github.check(slower.sha);
  assert.equal((await fixes.merge(slower)).merged, true);
  assert.equal(github.text(`apps/${FILE}`), POD.replace('timeoutSeconds: 1', 'timeoutSeconds: 2'));
});

test('not-harmless: a fix is one commit, and one that someone pushed more into is not merged', async () => {
  const ctx = setup({ maxOpen: 9 });
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  // A second commit that is harmless too: still not the fix that was written.
  const pushed = github.write(fix.branch, { 'apps/podinfo/deployment.yaml': RAISED.replace('timeoutSeconds: 1', 'timeoutSeconds: 2') });
  github.check(pushed);
  notMerged(await fixes.merge({ number: fix.number, sha: pushed }), 'not-harmless', /^#41 has 2 commits, and a fix is one\.$/);
  // A second commit that undoes the first hides nothing either.
  const hidden = handFix(github, { 'apps/podinfo/deployment.yaml': DEPLOY.replace('replicas: 1', 'replicas: 9') }, { head: `${PREFIX}hidden`, green: false });
  const undone = github.write(hidden.branch, { 'apps/podinfo/deployment.yaml': RAISED });
  github.check(undone);
  notMerged(await fixes.merge({ number: hidden.number, sha: undone }), 'not-harmless', /has 2 commits, and a fix is one\.$/);
  // A merge commit is one commit with two parents.
  github.write('main', { 'README.md': '# a second commit on main\n' });
  const tip = github.branches.get('main');
  const side = github.write('side', { 'apps/podinfo/deployment.yaml': RAISED });
  const merge = github.newCommit({ tree: github.commit(side).tree, parents: [tip, github.commit(tip).parents[0]] });
  github.branches.set(`${PREFIX}merge`, merge);
  const pr = github.open({ head: `${PREFIX}merge`, body: mark('podinfo/merge') });
  github.check(merge);
  github.says(pr.number, { mergeable: true, mergeable_state: 'clean' });
  notMerged(await fixes.merge({ number: pr.number, sha: merge }), 'not-harmless', /^the commit of #43 has 2 parents, and a fix has one\.$/);
  // A branch that holds nothing new.
  github.branches.set(`${PREFIX}empty`, tip);
  const empty = github.open({ head: `${PREFIX}empty`, body: mark('podinfo/empty') });
  github.check(tip);
  notMerged(await fixes.merge({ number: empty.number, sha: tip }), 'not-harmless', /^#44 has 0 commits, and a fix is one\.$/);
  // One commit that changes nothing.
  const same = github.newCommit({ tree: github.commit(tip).tree, parents: [tip] });
  github.branches.set(`${PREFIX}same`, same);
  const nothing = github.open({ head: `${PREFIX}same`, body: mark('podinfo/same') });
  github.check(same);
  notMerged(await fixes.merge({ number: nothing.number, sha: same }), 'not-harmless', /^it changes nothing\.$/);
  assert.equal(github.branches.get('main'), tip);
  assert.ok(!github.calls().some(call => call.startsWith('PUT ')));
});

test('not-harmless: a fix whose line was edited away is not ruled on', async () => {
  const ctx = setup();
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  github.pull(fix.number).body = 'Somebody rewrote this description.';
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'not-harmless', /^#41 no longer carries the line ämtli writes under a fix, so ämtli does not rule on it\.$/);
  github.pull(fix.number).body = null;
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'not-harmless', /no longer carries the line/);
  untouched(ctx);
  await refused(fixes.revert({ number: fix.number }), 409, /#41 no longer carries the line ämtli writes under a fix, so it is not treated as one/);
});

test('a fix that was rewritten is judged as it stands in git', async () => {
  const { github, fixes } = setup();
  const fix = await proposeOne(fixes);
  // The branch is replaced by one commit that only raises a value: the old
  // commit is refused as moved, the new one is merged for what it is.
  const better = github.write('rewritten', { 'apps/podinfo/deployment.yaml': RAISED });
  github.branches.set(fix.branch, better);
  github.check(fix.sha);
  github.check(better);
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'moved', /moved: its head is/);
  assert.equal((await fixes.merge({ number: fix.number, sha: better })).merged, true);
  assert.equal(github.text('apps/podinfo/deployment.yaml'), RAISED);
});

test('limit: so many fixes a day and no more, and one a day for a problem', async () => {
  const ctx = setup({ maxOpen: 99 });
  const { github, fixes, later } = ctx;
  const mergedFix = (n, more = {}) => {
    const fix = handFix(github, { [`apps/podinfo/extra-${n}.yaml`]: 'a: 1\n' }, { head: `${PREFIX}merged-${n}`, key: `merged-${n}`, ...more });
    github.merge(github.pull(fix.number));
    return fix;
  };
  // What does not count: a fix that was closed, a pull request that is no fix.
  github.pull(handFix(github, { 'README.md': '# closed\n' }, { head: `${PREFIX}closed` }).number).state = 'closed';
  github.write('feature/x', { 'README.md': '# more\n' });
  github.merge(github.open({ head: 'feature/x', body: mark('podinfo/oom') }));
  // A fix that took another back counts like any other: what a pull request
  // says it is stands in its text, and text can be edited.
  const first = mergedFix('revert', { revert: 1 });
  const second = mergedFix(2);

  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  // Two merged, and the limit is three: this one is the third.
  const third = await fixes.merge({ number: fix.number, sha: fix.sha });
  assert.equal(third.merged, true);

  const next = await fixes.raise({ ...WORDS, key: 'podinfo/slow', changes: [change({ at: `${APP}.livenessProbe.timeoutSeconds`, to: '2' })] });
  github.check(next.sha);
  const main = github.branches.get('main');
  notMerged(await fixes.merge({ number: next.number, sha: next.sha }), 'limit', new RegExp(`^3 fixes were merged in the last 24 hours \\(#${fix.number}, #${second.number}, #${first.number}\\), and FIXES_MAX_PER_DAY is 3\\.$`));
  assert.equal(github.branches.get('main'), main);
  // A day later there is room again.
  later(23.9);
  notMerged(await fixes.merge({ number: next.number, sha: next.sha }), 'limit', /3 fixes were merged in the last 24 hours/);
  later(0.2);
  assert.equal((await fixes.merge({ number: next.number, sha: next.sha })).merged, true);
});

test('limit: the day is 24 hours to the second, and a fix without its line counts', async () => {
  const ctx = setup({ maxPerDay: 1, maxOpen: 9 });
  const { github, fixes } = ctx;
  const old = handFix(github, { 'apps/podinfo/extra.yaml': 'a: 1\n' }, { body: 'the line is gone' });
  github.merge(github.pull(old.number));
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  const at = when => Object.assign(github.pull(old.number), { mergedAt: when, updated: when });
  at('2026-11-01T10:00:01Z');
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'limit', /^1 fix was merged in the last 24 hours \(#41\), and FIXES_MAX_PER_DAY is 1\.$/);
  at('2026-11-01T10:00:00Z');
  assert.equal((await fixes.merge({ number: fix.number, sha: fix.sha })).merged, true);
});

test('limit: a second fix for the same problem within a day waits for a person', async () => {
  const ctx = setup({ maxPerDay: 9 });
  const { github, fixes, later } = ctx;
  const first = await raiseOne(fixes);
  github.check(first.sha);
  assert.equal((await fixes.merge({ number: first.number, sha: first.sha })).merged, true);
  const again = await raiseOne(fixes, { changes: [change({ to: '256Mi' })] });
  github.check(again.sha);
  const main = github.branches.get('main');
  notMerged(await fixes.merge({ number: again.number, sha: again.sha }), 'limit', /^#41 was merged for the same problem less than 24 hours ago; a second fix for it waits for a person\.$/);
  assert.equal(github.branches.get('main'), main);
  // Another problem is not held up by it.
  const other = await fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  github.check(other.sha);
  assert.equal((await fixes.merge({ number: other.number, sha: other.sha })).merged, true);
  // A day after the first, the second is merged like any other.
  later(23.9);
  notMerged(await fixes.merge({ number: again.number, sha: again.sha }), 'limit', /^#41 was merged for the same problem/);
  later(0.2);
  assert.equal((await fixes.merge({ number: again.number, sha: again.sha })).merged, true);
  assert.equal(github.text('apps/podinfo/deployment.yaml'), DEPLOY.replace('memory: 64Mi ', 'memory: 256Mi '));
});

test('limit: it is said last, after the folder and the change', async () => {
  const ctx = setup({ maxPerDay: 0, maxOpen: 9 });
  const { github, fixes } = ctx;
  const harm = await proposeOne(fixes);
  github.check(harm.sha);
  notMerged(await fixes.merge({ number: harm.number, sha: harm.sha }), 'not-harmless', /spec\.replicas/);
  const held = await fixes.propose({ ...WORDS, key: 'backup/slow', files: [{ path: 'backup/cronjob.yaml', text: CRON.replace('memory: 256Mi', 'memory: 512Mi') }] });
  github.check(held.sha);
  notMerged(await fixes.merge({ number: held.number, sha: held.sha }), 'not-free-folder', /apps\/backup\/cronjob\.yaml/);
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'limit', /^FIXES_MAX_PER_DAY is 0, so ämtli merges no fix on its own\.$/);
  untouched(ctx);
});

test('limit: the fixes of the day are found among many closed pull requests, and none are missed', async () => {
  const ctx = setup({ maxPerDay: 1, maxOpen: 9 });
  const { github, fixes } = ctx;
  const old = handFix(github, { 'apps/podinfo/extra.yaml': 'a: 1\n' });
  github.merge(github.pull(old.number));
  // 150 other pull requests were closed after it.
  github.write('feature/x', { 'README.md': '# more\n' });
  for (let i = 0; i < 150; i += 1) github.open({ head: 'feature/x', title: `other ${i}` }).state = 'closed';
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  let from = github.seen.length;
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'limit', /1 fix was merged in the last 24 hours \(#41\)/);
  assert.equal(github.calls(from).filter(call => call.includes('state=closed')).length, 2, 'the second page was read');
  assert.ok(github.calls(from).every(call => !call.includes('state=closed') || call.includes('sort=updated&direction=desc&per_page=100')));

  // Reading stops at the first page that reaches back more than a day.
  for (const pr of github.pulls) if (pr.state === 'closed') Object.assign(pr, { updated: '2026-10-30T10:00:00Z', mergedAt: pr.mergedAt && '2026-10-30T10:00:00Z' });
  from = github.seen.length;
  assert.equal((await fixes.merge({ number: fix.number, sha: fix.sha })).merged, true);
  assert.equal(github.calls(from).filter(call => call.includes('state=closed')).length, 1);
});

test('limit: with more closed pull requests in a day than can be read, nothing is merged', async () => {
  const ctx = setup();
  const { github, fixes } = ctx;
  github.write('feature/x', { 'README.md': '# more\n' });
  for (let i = 0; i < 500; i += 1) github.open({ head: 'feature/x', title: `other ${i}` }).state = 'closed';
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'limit', /^more pull requests were closed in the last 24 hours than ämtli reads \(500\), so it cannot count its fixes among them\.$/);
  untouched(ctx);
  // One fewer, and every one of them was read.
  github.pulls.find(pr => pr.state === 'closed').state = 'open';
  assert.equal((await fixes.merge({ number: fix.number, sha: fix.sha })).merged, true);
});

test('what GitHub says when it is asked to merge is passed on', async () => {
  const ctx = setup({ maxOpen: 9, maxPerDay: 9 });
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  github.fail('PUT', /\/merge$/, 409, 'Head branch was modified. Review and try the merge again.');
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'moved', /^#41 moved while it was being merged\.$/);
  github.fail('PUT', /\/merge$/, 405, 'Required status check "validate" is expected.');
  notMerged(await fixes.merge({ number: fix.number, sha: fix.sha }), 'not-clean', /^GitHub answered 405: Required status check "validate" is expected\.$/);
  github.fail('PUT', /\/merge$/, 500, 'Server Error');
  await refused(fixes.merge({ number: fix.number, sha: fix.sha }), 500, /GitHub answered 500/);
  github.fail('PUT', /\/merge$/, 403, 'Resource not accessible by integration');
  await refused(fixes.merge({ number: fix.number, sha: fix.sha }), 403, /Resource not accessible/);
  // Before it is asked to merge at all, a failure of GitHub's is a failure.
  github.fail('GET', /\/check-runs$/, 500, 'Server Error');
  await refused(fixes.merge({ number: fix.number, sha: fix.sha }), 500, /GitHub answered 500/);
  assert.equal(github.branches.has(fix.branch), true, 'the branch of a fix that was not merged stays');
  assert.equal(github.branches.get('main'), ctx.main);
  // An answer that does not say "merged" is not taken for a merge.
  const said = createFixes({
    repo: REPO, path: 'apps', freeFolders: 'podinfo', token: 't', pause: async () => {},
    fetchImpl: (url, init) => (init.method === 'PUT' ? new Response(JSON.stringify({ merged: false, message: 'not now' }), { status: 200 }) : github.fetchImpl(url, init)),
  });
  notMerged(await said.merge({ number: fix.number, sha: fix.sha }), 'not-clean', /^GitHub did not merge #41: not now\.$/);
  assert.equal(github.branches.has(fix.branch), true);
});

test('a fix that did not help is taken back, and that is merged like a raise', async () => {
  const ctx = setup();
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  const merged = await fixes.merge({ number: fix.number, sha: fix.sha });
  const from = github.seen.length;
  const back = await fixes.revert({ number: fix.number });
  assert.deepEqual(back, {
    number: 42,
    url: 'https://github.com/example/gitops/pull/42',
    branch: 'aemtli-fix/revert-41-20261102T100000Z',
    sha: github.branches.get('aemtli-fix/revert-41-20261102T100000Z'),
    verdict: { harmless: true, free: true, changes: [{ path: FILE, at: LIMIT, from: '128Mi', to: '64Mi' }], reasons: [] },
  });
  assert.deepEqual(writes(github, from), ['POST /git/trees', 'POST /git/commits', 'POST /git/refs', 'POST /pulls'], 'the old file is in git already: no text is sent');
  assert.deepEqual(github.commit(back.sha).parents, [merged.sha]);
  assert.deepEqual(github.changedBetween(merged.sha, back.sha), ['apps/podinfo/deployment.yaml']);
  assert.deepEqual(github.entry('apps/podinfo/deployment.yaml', back.branch), { mode: '100644', type: 'blob', sha: github.blob(DEPLOY) });
  const pr = github.pull(back.number);
  assert.equal(pr.title, 'Revert "Raise resources.limits.memory of Deployment podinfo"');
  assert.equal(pr.body, `ämtli takes back #41. Every file that pull request changed goes back to what it was before it.

What changes:

- \`podinfo/deployment.yaml\`: \`spec.template.spec.containers[0].resources.limits.memory\` back from \`128Mi\` to \`64Mi\`

ämtli merges this itself once every check on it is green. It is the exact undoing of a change that was harmless, in a folder where ämtli may do that alone.

${mark('podinfo/oom', 41)}`);
  assert.equal(github.commit(back.sha).message, `Revert #41: podinfo/deployment.yaml

ämtli takes back pull request #41. podinfo/deployment.yaml goes back to
what it was before it.`);

  notMerged(await fixes.merge({ number: back.number, sha: back.sha }), 'pending', /no check has reported/);
  github.check(back.sha);
  const undone = await fixes.merge({ number: back.number, sha: back.sha });
  assert.deepEqual(undone, { merged: true, number: back.number, sha: github.branches.get('main') });
  assert.equal(github.text('apps/podinfo/deployment.yaml'), DEPLOY);
  assert.equal(github.branches.has(back.branch), false);
});

test('taking a fix back is never held up by a count, and counts for the fixes after it', async () => {
  const ctx = setup({ maxPerDay: 1, maxOpen: 1 });
  const { github, fixes } = ctx;
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  await fixes.merge({ number: fix.number, sha: fix.sha });
  // One fix is open, which is all that may be: the one that was merged can still be taken back.
  const open = await proposeOne(fixes);
  await refused(fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] }), 409, /FIXES_MAX_OPEN is 1/);
  const back = await fixes.revert({ number: fix.number });
  github.check(back.sha);
  // The one fix of the day is merged already, and for this very problem.
  assert.equal((await fixes.merge({ number: back.number, sha: back.sha })).merged, true);
  assert.equal(github.text('apps/podinfo/deployment.yaml'), DEPLOY);
  // The day's count is two now: the fix and its undoing.
  github.pull(open.number).state = 'closed';
  const next = await fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  github.check(next.sha);
  notMerged(await fixes.merge({ number: next.number, sha: next.sha }), 'limit', new RegExp(`^2 fixes were merged in the last 24 hours \\(#${back.number}, #${fix.number}\\), and FIXES_MAX_PER_DAY is 1\\.$`));
});

test('a fix of several files is taken back whole', async () => {
  const { github, fixes } = setup({ files: { 'apps/podinfo/second.yaml': deployment('second') } });
  const fix = await fixes.raise({ ...WORDS, changes: [change(), change({ path: 'podinfo/second.yaml', name: 'second', at: `${APP}.resources.limits.cpu`, to: '2' })] });
  github.check(fix.sha);
  await fixes.merge({ number: fix.number, sha: fix.sha });
  const back = await fixes.revert({ number: fix.number });
  assert.deepEqual(back.verdict.changes, [
    { path: FILE, at: LIMIT, from: '128Mi', to: '64Mi' },
    { path: 'podinfo/second.yaml', at: `${APP}.resources.limits.cpu`, from: '"2"', to: '"1"' },
  ]);
  assert.equal(github.commit(back.sha).message, `Revert #41: podinfo/deployment.yaml and 1 more

ämtli takes back pull request #41. podinfo/deployment.yaml and
podinfo/second.yaml go back to what they were before it.`);
  github.check(back.sha);
  assert.equal((await fixes.merge({ number: back.number, sha: back.sha })).merged, true);
  assert.equal(github.text('apps/podinfo/deployment.yaml'), DEPLOY);
  assert.equal(github.text('apps/podinfo/second.yaml'), deployment('second'));
});

test('a fix a person merged is taken back too, and a person merges that as well', async () => {
  const ctx = setup({ maxOpen: 9 });
  const { github, fixes } = ctx;
  const fix = await proposeOne(fixes);
  github.merge(github.pull(fix.number));
  const back = await fixes.revert({ number: fix.number });
  assert.deepEqual(back.verdict, {
    harmless: false,
    free: false,
    changes: [{ path: FILE, at: 'spec.replicas', from: '2', to: '1' }],
    reasons: ['#41 was not harmless itself: podinfo/deployment.yaml: spec.replicas is not a value ämtli may raise on its own'],
  });
  assert.equal(github.pull(back.number).title, 'Revert "Fix: podinfo is killed for memory"');
  assert.match(github.pull(back.number).body, /What changes:\n\n- `podinfo\/deployment\.yaml`, back to what it was\n\nThis waits for a person to merge it\./);
  // What stands against it is in a fence, in lines of at most 100 characters.
  assert.deepEqual(fences(github.pull(back.number).body), [{
    fence: 3,
    text: '#41 was not harmless itself: podinfo/deployment.yaml: spec.replicas is not a value ämtli may raise\non its own',
  }]);
  assert.equal(github.text('apps/podinfo/deployment.yaml', back.branch), DEPLOY);
  github.check(back.sha);
  const main = github.branches.get('main');
  notMerged(await fixes.merge({ number: back.number, sha: back.sha }), 'not-harmless', /^#41, which it takes back, was not harmless itself: podinfo\/deployment\.yaml: spec\.replicas is not a value ämtli may raise on its own\.$/);
  assert.equal(github.branches.get('main'), main);

  // From a folder where a fix may only be proposed: harmless, and still a person's to merge.
  const held = await fixes.propose({ ...WORDS, key: 'backup/slow', files: [{ path: 'backup/cronjob.yaml', text: CRON.replace('memory: 256Mi', 'memory: 512Mi') }] });
  github.merge(github.pull(held.number));
  const heldBack = await fixes.revert({ number: held.number });
  assert.equal(heldBack.verdict.harmless, true);
  assert.equal(heldBack.verdict.free, false);
  assert.deepEqual(heldBack.verdict.reasons, ['the folder backup is not one where ämtli merges on its own (media, podinfo)']);
  github.check(heldBack.sha);
  notMerged(await fixes.merge({ number: heldBack.number, sha: heldBack.sha }), 'not-free-folder', /apps\/backup\/cronjob\.yaml/);

  // A fix by hand whose file ämtli cannot read: it is taken back for a person, and nothing is said to be harmless.
  const big = setup({ files: { 'apps/podinfo/big.yaml': 'a: 1\n' } });
  const grown = handFix(big.github, { 'apps/podinfo/big.yaml': `a: ${'x'.repeat(64 * 1024)}\n` }, { key: 'podinfo/big' });
  big.github.merge(big.github.pull(grown.number));
  const small = await big.fixes.revert({ number: grown.number });
  assert.deepEqual(small.verdict, { harmless: false, free: false, changes: [], reasons: ['podinfo/big.yaml is 65540 bytes, and ämtli reads at most 65536.'] });
  assert.match(big.github.pull(small.number).body, /This waits for a person to merge it\./);
  assert.equal(big.github.text('apps/podinfo/big.yaml', small.branch), 'a: 1\n');
  big.github.check(small.sha);
  notMerged(await big.fixes.merge(small), 'not-harmless', /^#41, which it takes back, was not harmless itself: podinfo\/big\.yaml is 65540 bytes, and ämtli reads at most 65536\.$/);
});

test('taking back is refused where there is nothing to take back, or no telling what', async () => {
  const ctx = setup({ maxOpen: 99, maxPerDay: 99 });
  const { github, fixes } = ctx;
  for (const number of [undefined, null, '41', 0, 1.5]) await refused(fixes.revert({ number }), 400, /is not a pull request number/);
  await refused(fixes.revert(), 400, /is not a pull request number/);
  await refused(fixes.revert({ number: 999 }), 404, /GitHub answered 404/);

  const fix = await raiseOne(fixes);
  await refused(fixes.revert({ number: fix.number }), 409, /^#41 was not merged, so there is nothing to take back$/);
  github.pull(fix.number).state = 'closed';
  await refused(fixes.revert({ number: fix.number }), 409, /was not merged/);
  github.pull(fix.number).state = 'open';
  github.check(fix.sha);
  await fixes.merge({ number: fix.number, sha: fix.sha });

  // No fix: another branch, a fork.
  github.write('feature/x', { 'apps/podinfo/service.yaml': SERVICE.replace('9898', '9899') });
  const other = github.open({ head: 'feature/x', body: mark('x') });
  github.merge(other);
  await refused(fixes.revert({ number: other.number }), 409, /#42 is not a fix of ämtli's/);

  const back = await fixes.revert({ number: fix.number });
  const from = github.seen.length;
  await refused(fixes.revert({ number: fix.number }), 409, new RegExp(`^#${back.number} already takes #${fix.number} back$`));
  github.check(back.sha);
  await fixes.merge({ number: back.number, sha: back.sha });
  // What takes a fix back is not itself taken back.
  await refused(fixes.revert({ number: back.number }), 409, new RegExp(`^#${back.number} itself takes #${fix.number} back; a fix that is wanted again is written again$`));
  // The branch no longer holds what the fix wrote: it was taken back already.
  await refused(fixes.revert({ number: fix.number }), 409, /^main no longer holds what #41 wrote to podinfo\/deployment\.yaml; it is taken back by hand$/);
  assert.deepEqual(writes(github, from).filter(call => call.startsWith('POST ')), []);

  // Changed since by someone else.
  const second = await raiseOne(fixes, { key: 'podinfo/again' });
  github.check(second.sha);
  await fixes.merge({ number: second.number, sha: second.sha });
  github.write('main', { 'apps/podinfo/deployment.yaml': RAISED.replace('replicas: 1', 'replicas: 2') });
  await refused(fixes.revert({ number: second.number }), 409, /main no longer holds what #\d+ wrote to podinfo\/deployment\.yaml/);

  // A merged fix that did more than rewrite a few manifests of one folder.
  // Each is a change of its own kind, on files the others leave alone.
  const more = [
    // A file that was not there.
    { 'apps/podinfo/extra.yaml': deployment('extra') },
    // A file that is no manifest, and files outside the folders.
    { 'apps/podinfo/notes.txt': 'more notes\n' },
    { 'README.md': '# other\n' },
    { 'apps/top.yaml': 'kind: Other\n' },
    // Four manifests of one folder, each of them there before.
    { 'apps/podinfo/deployment.yaml': `${DEPLOY}# a\n`, 'apps/podinfo/service.yaml': `${SERVICE}# a\n`, 'apps/podinfo/kustomization.yaml': `${KUSTOMIZATION}# a\n`, 'apps/podinfo/jobs/cleanup.yaml': `${CRON}# a\n` },
    // Manifests of two folders.
    { 'apps/podinfo/kustomization.yaml': `${KUSTOMIZATION}# b\n`, 'apps/backup/cronjob.yaml': `${CRON}# b\n` },
    // A manifest that became a program.
    { 'apps/podinfo/jobs/cleanup.yaml': { text: CRON, mode: '100755' } },
    // Nothing at all.
    {},
    // A file that is gone.
    { 'apps/podinfo/service.yaml': null },
  ];
  for (const [i, changes] of more.entries()) {
    const odd = handFix(github, changes, { head: `${PREFIX}odd-${i}`, key: `odd-${i}` });
    assert.equal(github.merge(github.pull(odd.number)), true, 'the fixture merges');
    await refused(fixes.revert({ number: odd.number }), 409, new RegExp(`^#${odd.number} did more than rewrite up to 3 manifests of one folder under apps; it is taken back by hand$`));
  }
  // Two commits, merged by hand.
  const two = handFix(github, { 'apps/backup/cronjob.yaml': `${CRON}# c\n` }, { head: `${PREFIX}two`, key: 'two' });
  github.write(two.branch, { 'apps/backup/cronjob.yaml': `${CRON}# d\n` });
  assert.equal(github.merge(github.pull(two.number)), true);
  await refused(fixes.revert({ number: two.number }), 409, /has 2 commits, and a fix is one\. ämtli cannot take it back; that is done by hand$/);
  // In a folder that is on neither list.
  const vault = handFix(github, { 'apps/vault/deployment.yaml': deployment('vault').replace('memory: 64Mi ', 'memory: 128Mi ') }, { head: `${PREFIX}vault`, key: 'vault' });
  github.merge(github.pull(vault.number));
  await refused(fixes.revert({ number: vault.number }), 403, /taking back a fix is not allowed in the folder "vault", only in backup, media, podinfo/);
  // Into another branch.
  github.write('other', { 'README.md': '# other\n' });
  const elsewhere = handFix(github, { 'apps/media/deployment.yaml': `${deployment('media')}# c\n` }, { head: `${PREFIX}elsewhere`, key: 'elsewhere', onto: 'other' });
  assert.equal(github.merge(github.pull(elsewhere.number)), true);
  await refused(fixes.revert({ number: elsewhere.number }), 409, /went into other, not into main/);
});

test('a fix from a folder where values are raised is taken back, though no fix may be proposed there', async () => {
  const { github, fixes } = setup();
  const fix = await fixes.raise({ ...WORDS, key: 'media/oom', changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  github.check(fix.sha);
  await fixes.merge({ number: fix.number, sha: fix.sha });
  const back = await fixes.revert({ number: fix.number });
  assert.equal(back.verdict.free, true);
  github.check(back.sha);
  assert.equal((await fixes.merge({ number: back.number, sha: back.sha })).merged, true);
  assert.equal(github.text('apps/media/deployment.yaml'), deployment('media'));
});

test('with more open pull requests than can be read, a fix is not taken back twice by guess', async () => {
  const { github, fixes } = setup();
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  await fixes.merge({ number: fix.number, sha: fix.sha });
  github.write('feature/x', { 'README.md': '# more\n' });
  for (let i = 0; i < 500; i += 1) github.open({ head: 'feature/x', title: `other ${i}` });
  const from = github.seen.length;
  await refused(fixes.revert({ number: fix.number }), 409, /more than 500 pull requests are open in example\/gitops; ämtli cannot tell whether #41 is being taken back already/);
  assert.deepEqual(writes(github, from), []);
});

test('a pull request that only says it takes a fix back is judged by what it changes', async () => {
  const ctx = setup({ maxOpen: 99, maxPerDay: 0 });
  const { github, fixes } = ctx;
  // The real thing first: a fix by hand that is harmless, merged, so there is something to take back.
  const raised = handFix(github, { 'apps/podinfo/deployment.yaml': RAISED }, { head: `${PREFIX}raised`, key: 'podinfo/oom' });
  github.merge(github.pull(raised.number));
  const proposal = handFix(github, { 'apps/media/deployment.yaml': deployment('media').replace('replicas: 1', 'replicas: 2') }, { head: `${PREFIX}replicas`, key: 'media/replicas' });
  github.merge(github.pull(proposal.number));
  const claim = (i, changes, revert) => handFix(github, changes, { head: `${PREFIX}claim-${i}`, key: 'podinfo/oom', revert });

  const each = [
    // Not the file as it was before the fix.
    [{ 'apps/podinfo/deployment.yaml': DEPLOY.replace('memory: 64Mi ', 'memory: 96Mi ') }, raised.number, /^it is not the exact undoing of #41: a file differs from what it was before that fix\.$/],
    [{ 'apps/podinfo/deployment.yaml': DEPLOY.replace('replicas: 1', 'replicas: 0') }, raised.number, /it is not the exact undoing of #41/],
    // The file as it was, and something else with it.
    [{ 'apps/podinfo/deployment.yaml': DEPLOY, 'apps/podinfo/service.yaml': SERVICE.replace('9898', '22') }, raised.number, /it is not the exact undoing of #41/],
    // Another file altogether.
    [{ 'apps/podinfo/service.yaml': SERVICE.replace('9898', '22') }, raised.number, /it is not the exact undoing of #41/],
    // As it was, but as a program.
    [{ 'apps/podinfo/deployment.yaml': { text: DEPLOY, mode: '100755' } }, raised.number, /it is not the exact undoing of #41/],
    // The exact undoing of a fix that was not harmless.
    [{ 'apps/media/deployment.yaml': deployment('media') }, proposal.number, /^#42, which it takes back, was not harmless itself: media\/deployment\.yaml: spec\.replicas is not a value ämtli may raise on its own\.$/],
    // It names what is no merged fix: itself, nothing, a number that does not exist.
    [{ 'apps/podinfo/deployment.yaml': DEPLOY }, 999, /^it says it takes back #999, which is not a merged fix of ämtli's\.$/],
  ];
  for (const [i, [changes, revert, detail]] of each.entries()) {
    const pr = claim(i, changes, revert);
    notMerged(await fixes.merge(pr), 'not-harmless', detail);
  }
  // It names a pull request that is open, one that is no fix, and one that itself takes a fix back.
  const open = handFix(github, { 'apps/podinfo/service.yaml': SERVICE.replace('9898', '22') }, { head: `${PREFIX}still-open`, key: 'open' });
  github.write('feature/x', { 'README.md': '# more\n' });
  const plain = github.open({ head: 'feature/x', body: mark('x') });
  github.merge(plain);
  const earlier = handFix(github, { 'apps/podinfo/kustomization.yaml': 'resources: []\n' }, { head: `${PREFIX}earlier`, key: 'earlier', revert: raised.number });
  github.merge(github.pull(earlier.number));
  for (const [i, named] of [open.number, plain.number, earlier.number].entries()) {
    const pr = claim(`named-${i}`, { 'apps/podinfo/deployment.yaml': DEPLOY }, named);
    notMerged(await fixes.merge(pr), 'not-harmless', new RegExp(`^it says it takes back #${named}, which is not a merged fix of ämtli's\\.$`));
  }
  // It names a merged fix that was more than one commit: there is no telling what that changed.
  const twice = handFix(github, { 'apps/media/deployment.yaml': deployment('media').replace('memory: 64Mi ', 'memory: 100Mi ') }, { head: `${PREFIX}twice`, key: 'media/oom' });
  github.write(`${PREFIX}twice`, { 'apps/media/deployment.yaml': deployment('media').replace('memory: 64Mi ', 'memory: 128Mi ') });
  github.merge(github.pull(twice.number));
  const undoing = handFix(github, { 'apps/media/deployment.yaml': deployment('media') }, { head: `${PREFIX}claim-twice`, key: 'media/oom', revert: twice.number });
  notMerged(await fixes.merge(undoing), 'not-harmless', new RegExp(`^#${twice.number} has 2 commits, and a fix is one\\.$`));
  assert.equal(github.text('apps/podinfo/deployment.yaml'), RAISED);
  assert.ok(!github.calls().some(call => call.startsWith('PUT ')));

  // A fix GitHub fails to show is a failure, and not a fix that is not there.
  const unseen = claim('unseen', { 'apps/podinfo/deployment.yaml': DEPLOY }, raised.number);
  github.fail('GET', new RegExp(`/pulls/${raised.number}$`), 500, 'Server Error');
  await refused(fixes.merge(unseen), 500, /GitHub answered 500/);
  assert.ok(!github.calls().some(call => call.startsWith('PUT ')));
  github.pull(unseen.number).state = 'closed';

  // And the exact undoing of the harmless one is merged, with the day's count at zero.
  const real = claim('real', { 'apps/podinfo/deployment.yaml': DEPLOY }, raised.number);
  assert.equal((await fixes.merge(real)).merged, true);
  assert.equal(github.text('apps/podinfo/deployment.yaml'), DEPLOY);
});

test('a token can be a function, asked on every call: the App\'s token runs out after an hour', async () => {
  const github = fakeGitHub({ repo: REPO, files: FILES });
  let n = 0;
  const fixes = createFixes({ repo: REPO, path: 'apps', folders: 'podinfo', token: async () => `t${++n}`, fetchImpl: github.fetchImpl });
  await fixes.open();
  await fixes.open();
  assert.deepEqual(github.seen.map(call => call.auth), ['Bearer t1', 'Bearer t2']);
});

test('the tools: five that read, four that write, each with what it needs', () => {
  const { fixes } = setup();
  const tools = fixTools(fixes);
  assert.deepEqual(tools.map(t => t.name), ['fixes_folders', 'fixes_files', 'fixes_read', 'fixes_find', 'fixes_open', 'fixes_propose', 'fixes_raise', 'fixes_merge', 'fixes_revert']);
  assert.deepEqual(tools.filter(t => t.annotations.readOnlyHint).map(t => t.name), ['fixes_folders', 'fixes_files', 'fixes_read', 'fixes_find', 'fixes_open']);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    // Only the folder list stays inside the server; every other tool reads or writes GitHub.
    assert.equal(tool.annotations.openWorldHint, tool.name !== 'fixes_folders');
    assert.ok(tool.description.length > 20);
  }
  const required = Object.fromEntries(tools.map(t => [t.name, t.inputSchema.required]));
  assert.deepEqual(required, {
    fixes_folders: [],
    fixes_files: ['folder'],
    fixes_read: ['path'],
    fixes_find: ['folder', 'kind', 'name'],
    fixes_open: [],
    fixes_propose: ['key', 'problem', 'why', 'files'],
    fixes_raise: ['key', 'problem', 'why', 'changes'],
    fixes_merge: ['number', 'sha'],
    fixes_revert: ['number'],
  });
  const propose = tools.find(t => t.name === 'fixes_propose').inputSchema.properties.files;
  assert.deepEqual([propose.minItems, propose.maxItems, propose.items.required], [1, 3, ['path', 'text']]);
  const raise = tools.find(t => t.name === 'fixes_raise').inputSchema.properties.changes;
  assert.deepEqual([raise.minItems, raise.maxItems, raise.items.required], [1, 4, ['path', 'kind', 'name', 'at', 'to']]);
});

test('each tool calls the function of its name, with what it was given', async () => {
  const { github, fixes } = setup({ maxOpen: 9 });
  const run = (name, args) => fixTools(fixes).find(tool => tool.name === name).run(args);
  assert.deepEqual(await run('fixes_folders', {}), { propose: ['backup', 'podinfo'], free: ['media', 'podinfo'] });
  assert.deepEqual((await run('fixes_files', { folder: 'media' })).files.map(f => f.path), ['media/deployment.yaml']);
  assert.equal((await run('fixes_read', { path: 'media/deployment.yaml' })).text, deployment('media'));
  assert.deepEqual((await run('fixes_find', { folder: 'media', kind: 'Deployment', name: 'media' })).found.map(d => d.path), ['media/deployment.yaml']);
  const proposed = await run('fixes_propose', { ...WORDS, key: 'podinfo/replicas', files: [{ path: FILE, text: DEPLOY.replace('replicas: 1', 'replicas: 2') }] });
  assert.equal(github.pull(proposed.number).title, 'Fix: podinfo is killed for memory');
  const raised = await run('fixes_raise', { ...WORDS, changes: [change({ path: 'media/deployment.yaml', name: 'media' })] });
  assert.equal(github.pull(raised.number).title, 'Raise resources.limits.memory of Deployment media');
  assert.deepEqual((await run('fixes_open', {})).fixes.map(fix => fix.number), [raised.number, proposed.number]);
  github.check(raised.sha);
  assert.deepEqual(await run('fixes_merge', { number: raised.number, sha: raised.sha }), { merged: true, number: raised.number, sha: github.branches.get('main') });
  const back = await run('fixes_revert', { number: raised.number });
  assert.equal(github.pull(back.number).title, 'Revert "Raise resources.limits.memory of Deployment media"');
  assert.equal(github.text('apps/media/deployment.yaml', back.branch), deployment('media'));
});

test('left to its own clock, the server waits two seconds before it asks GitHub again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { github } = setup();
  // No pause is handed in: the wait is the server's own.
  const fixes = createFixes({ repo: REPO, path: 'apps', freeFolders: 'podinfo', token: 't', fetchImpl: github.fetchImpl, now: () => new Date('2026-11-02T10:00:00Z') });
  const fix = await raiseOne(fixes);
  github.check(fix.sha);
  const unsure = { mergeable: null, mergeable_state: 'unknown' };
  github.says(fix.number, unsure, unsure, { mergeable: true, mergeable_state: 'clean' });
  const asked = () => github.calls().filter(call => call === `GET /pulls/${fix.number}`).length;
  // Everything but the wait is done by the time a few turns of the loop have passed.
  const settled = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise(resolve => { setImmediate(resolve); });
  };
  let answer = null;
  const merging = fixes.merge(fix).then(result => { answer = result; });
  await settled();
  assert.equal(asked(), 1);
  t.mock.timers.tick(1999);
  await settled();
  assert.equal(asked(), 1, 'not before two seconds are over');
  t.mock.timers.tick(1);
  await settled();
  assert.equal(asked(), 2);
  assert.equal(answer, null);
  t.mock.timers.tick(2000);
  await settled();
  // The third answer is clean; the fourth look is the last one before the merge.
  assert.equal(asked(), 4);
  await merging;
  assert.equal(answer.merged, true);
});

test('over stdio: a call that works, and a refusal the caller can read', async () => {
  const { github, fixes } = setup();
  const input = new PassThrough();
  const output = new PassThrough();
  const out = [];
  const logged = [];
  let buffer = '';
  const answered = new Promise(resolve => {
    output.on('data', d => {
      buffer += d.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      out.push(...lines.filter(Boolean).map(l => JSON.parse(l)));
      if (out.length === 6) resolve();
    });
  });
  const done = serveStdio({ name: 'fixes', version: '1', tools: fixTools(fixes), input, output, log: (message, fields) => logged.push({ message, ...fields }) });
  const ask = (id, name, args) => input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  ask(2, 'fixes_folders', {});
  ask(3, 'fixes_read', { path: FILE });
  ask(4, 'fixes_read', { path: 'vault/deployment.yaml' });
  ask(5, 'fixes_raise', { ...WORDS, changes: [change()] });
  ask(6, 'fixes_merge', { number: 41, sha: 'not-a-sha @owner' });
  await answered;
  input.end();
  await done;
  const result = id => out.find(m => m.id === id).result;
  assert.equal(result(1).tools.length, 9);
  assert.deepEqual(JSON.parse(result(2).content[0].text), { propose: ['backup', 'podinfo'], free: ['media', 'podinfo'] });
  assert.equal(JSON.parse(result(3).content[0].text).text, DEPLOY);
  assert.equal(result(4).isError, true);
  assert.match(result(4).content[0].text, /reading is not allowed in the folder "vault"/);
  assert.equal(JSON.parse(result(5).content[0].text).verdict.free, true);
  assert.equal(github.pulls.length, 1);
  assert.equal(result(6).isError, true);
  assert.match(result(6).content[0].text, /"not-a-sha \(at\)owner" is not a full commit sha/);
  // The log gets the tool and the code, and nothing a caller said.
  assert.deepEqual(logged, [
    { message: 'fixes_read: failed', level: 'warn', tool: 'fixes_read', code: 403 },
    { message: 'fixes_merge: failed', level: 'warn', tool: 'fixes_merge', code: 400 },
  ]);
});

/**
 * Runs `aemtli mcp-fixes` as a gateway would, sends it requests, and resolves
 * with its answers once all are in. An answer that does not come would keep
 * the child waiting for more, and the test with it: after `deadline` the child
 * is stopped, and the requests that got no answer are named.
 */
function command(env, requests, { deadline = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'mcp-fixes'], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const answers = [];
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      const missing = requests.map((request, i) => [request, i]).filter(([request]) => !answers.some(answer => answer.id === request.id)).map(([request, i]) => `request ${i + 1} (${request.method})`);
      child.kill();
      reject(new Error(`no answer to ${missing.join(', ')} within ${deadline} ms; the server said: ${err.slice(0, 500)}`));
    }, deadline);
    child.stdout.on('data', chunk => {
      out += chunk;
      const lines = out.split('\n');
      out = lines.pop();
      answers.push(...lines.filter(Boolean).map(line => JSON.parse(line)));
      if (answers.length === requests.length) child.stdin.end();
    });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, answers, err });
    });
    for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
    if (!requests.length) child.stdin.end();
  });
}

test('the command helper stops a server whose answer does not come, and names what is missing', { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aemtli-fixes-'));
  try {
    writeFileSync(join(dir, 'token'), 'ghs-from-a-file\n');
    const env = { FIXES_REPO: REPO, FIXES_PATH: 'apps', FIXES_TOKEN_FILE: join(dir, 'token'), GITHUB_API: 'http://127.0.0.1:9' };
    // A notification gets no answer, so as a request it is one that never
    // comes. The ping is answered unless the child is slow to start.
    await assert.rejects(command(env, [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }], { deadline: 3000 }),
      /^Error: no answer to (?:request 1 \(ping\), )?request 2 \(notifications\/initialized\) within 3000 ms/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the command: aemtli mcp-fixes serves the tools from its settings, with a token from a file', async () => {
  const github = fakeGitHub({ repo: REPO, files: FILES });
  const served = await github.listen();
  const dir = mkdtempSync(join(tmpdir(), 'aemtli-fixes-'));
  try {
    writeFileSync(join(dir, 'token'), 'ghs-from-a-file\n');
    const env = { FIXES_REPO: REPO, FIXES_PATH: 'apps', FIXES_FOLDERS: 'podinfo,backup', FIXES_FREE_FOLDERS: 'podinfo', FIXES_MAX_OPEN: '1', FIXES_TOKEN_FILE: join(dir, 'token'), GITHUB_API: served.url };
    const call = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const ran = await command(env, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      call(3, 'fixes_folders'),
      call(4, 'fixes_read', { path: FILE }),
      call(5, 'fixes_raise', { ...WORDS, changes: [change()] }),
    ]);
    assert.equal(ran.code, 0, ran.err);
    const result = id => ran.answers.find(m => m.id === id).result;
    assert.equal(result(1).serverInfo.name, 'aemtli-fixes');
    assert.deepEqual(result(2).tools.map(t => t.name), ['fixes_folders', 'fixes_files', 'fixes_read', 'fixes_find', 'fixes_open', 'fixes_propose', 'fixes_raise', 'fixes_merge', 'fixes_revert']);
    assert.deepEqual(JSON.parse(result(3).content[0].text), { propose: ['backup', 'podinfo'], free: ['podinfo'] });
    assert.equal(JSON.parse(result(4).content[0].text).text, DEPLOY);
    assert.equal(JSON.parse(result(5).content[0].text).number, 41);
    assert.equal(github.text('apps/podinfo/deployment.yaml', JSON.parse(result(5).content[0].text).branch), RAISED);
    assert.ok(github.seen.length > 0 && github.seen.every(seen => seen.auth === 'Bearer ghs-from-a-file'));
    // FIXES_MAX_OPEN reached the server: a second fix is refused.
    const again = await command(env, [call(1, 'fixes_propose', { ...WORDS, key: 'podinfo/replicas', files: [{ path: FILE, text: DEPLOY.replace('replicas: 1', 'replicas: 2') }] })]);
    assert.match(again.answers[0].result.content[0].text, /FIXES_MAX_OPEN is 1/);
    assert.equal(again.err.includes('ghs-from-a-file'), false, 'the token is in no log line');
    // FIXES_BRANCH reached it too: what is read is what stands on that branch.
    github.write('live', { 'apps/podinfo/deployment.yaml': DEPLOY.replace('replicas: 1', 'replicas: 3') });
    const live = await command({ ...env, FIXES_BRANCH: 'live' }, [call(1, 'fixes_read', { path: FILE })]);
    assert.equal(JSON.parse(live.answers[0].result.content[0].text).text, DEPLOY.replace('replicas: 1', 'replicas: 3'));
    writeFileSync(join(dir, 'empty'), '\n');

    // Wrong settings end it before it serves anything, with a line that says which.
    for (const [change_, why] of [
      [{ FIXES_REPO: '' }, /FIXES_REPO must be set/],
      [{ FIXES_PATH: '' }, /FIXES_PATH must be set/],
      [{ FIXES_REPO: 'gitops' }, /FIXES_REPO must be \\"owner\/name\\"/],
      [{ FIXES_FREE_FOLDERS: 'podinfo,../vault' }, /FIXES_FREE_FOLDERS lists \\"\.\.\/vault\\", which is not a folder name/],
      [{ FIXES_FOLDERS: 'a/b' }, /FIXES_FOLDERS lists \\"a\/b\\"/],
      [{ FIXES_MAX_PER_DAY: 'lots' }, /FIXES_MAX_PER_DAY must be a whole number/],
      [{ FIXES_TOKEN_FILE: '', GITHUB_APP_ID: '' }, /GITHUB_APP_ID must be set/],
      // A token file that holds a line end and nothing else holds no token.
      [{ FIXES_TOKEN_FILE: join(dir, 'empty') }, /a token is needed to read and propose fixes/],
    ]) {
      const stopped = await command({ ...env, ...change_ }, []);
      assert.equal(stopped.code, 2, JSON.stringify(change_));
      assert.match(stopped.err, why);
      assert.deepEqual(stopped.answers, []);
    }
  } finally {
    await served.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the command: without a token file it asks the App for a token for that one repository and for what a fix needs', async () => {
  const github = fakeGitHub({ repo: REPO, files: FILES });
  const served = await github.listen();
  const dir = mkdtempSync(join(tmpdir(), 'aemtli-fixes-'));
  try {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(join(dir, 'app.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const env = { FIXES_REPO: REPO, FIXES_PATH: 'apps', FIXES_FREE_FOLDERS: 'podinfo', GITHUB_APP_ID: '1234', GITHUB_APP_KEY_FILE: join(dir, 'app.pem'), GITHUB_API: served.url };
    const call = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const ran = await command(env, [call(1, 'fixes_read', { path: FILE })]);
    assert.equal(ran.code, 0, ran.err);
    assert.equal(JSON.parse(ran.answers[0].result.content[0].text).text, DEPLOY);
    // The App is asked once, for this repository alone and for four permissions, none of them Workflows.
    const asked = github.seen.filter(seen => seen.path.startsWith('/app/'));
    assert.deepEqual(asked.map(seen => `${seen.method} ${seen.path}`), ['GET /app/installations?per_page=100', 'POST /app/installations/7/access_tokens']);
    assert.deepEqual(asked[1].body, { repositories: ['gitops'], permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' } });
    // The repository is only ever called with that token.
    const calls = github.seen.filter(seen => seen.path.startsWith('/repos/'));
    assert.ok(calls.length > 0 && calls.every(seen => seen.auth === `Bearer ${APP_TOKEN}`));
  } finally {
    await served.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
