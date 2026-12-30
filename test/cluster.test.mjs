import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setImmediate } from 'node:timers';
import { findProblems, findChurn, underChurn, findOutOfMemory, redact, createCluster, createKubeApi, clusterTools, namespaces } from '../src/mcp/cluster.mjs';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const ago = minutes => new Date(NOW - minutes * 60_000).toISOString();
const meta = (name, namespace = 'aemtli', extra = {}) => ({ metadata: { name, namespace, creationTimestamp: ago(600), ...extra } });
const cond = (type, status, message) => ({ type, status, ...(message ? { message } : {}) });

const pod = (name, { phase = 'Running', waiting, owner, created = ago(600), init } = {}) => ({
  ...meta(name, 'apps', { creationTimestamp: created, ownerReferences: owner ? [{ kind: owner.kind, name: owner.name, controller: true }] : undefined }),
  status: {
    phase,
    containerStatuses: [{ name: 'c', state: waiting ? { waiting: { reason: waiting } } : { running: {} } }],
    ...(init ? { initContainerStatuses: [{ name: 'i', state: { waiting: { reason: init } } }] } : {}),
  },
});
const job = (name, cron, outcome, minutesAgo, ns = 'backup', message) => ({
  ...meta(name, ns, { creationTimestamp: ago(minutesAgo), ownerReferences: [{ kind: 'CronJob', name: cron }] }),
  status: { conditions: outcome === 'running' ? [] : [cond(outcome === 'failed' ? 'Failed' : 'Complete', 'True', message)] },
});

test('every kind of problem is found once, with a key that stays, and the handgrip that may help', () => {
  const problems = findProblems({
    apps: [
      { ...meta('pi-backup', 'argocd'), status: { health: { status: 'Degraded' }, sync: { status: 'Synced' } } },
      { ...meta('aemtli', 'argocd'), status: { health: { status: 'Healthy' }, sync: { status: 'OutOfSync' } } },
      { ...meta('fine', 'argocd'), status: { health: { status: 'Progressing' }, sync: { status: 'Synced' } } },
    ],
    replicaSets: [{ metadata: { name: 'web-abc', namespace: 'apps', ownerReferences: [{ kind: 'Deployment', name: 'web' }] } }],
    pods: [
      pod('web-abc-1', { waiting: 'CrashLoopBackOff', owner: { kind: 'ReplicaSet', name: 'web-abc' } }),
      pod('web-abc-2', { waiting: 'CrashLoopBackOff', owner: { kind: 'ReplicaSet', name: 'web-abc' } }),
      pod('db-0', { init: 'ImagePullBackOff', owner: { kind: 'StatefulSet', name: 'db' } }),
      pod('new', { phase: 'Pending', created: ago(2) }),
      pod('stuck', { phase: 'Pending', created: ago(30) }),
      pod('job-pod', { waiting: 'CrashLoopBackOff', owner: { kind: 'Job', name: 'x' } }),
      pod('done', { phase: 'Succeeded' }),
    ],
    deployments: [
      { ...meta('web', 'apps'), spec: { replicas: 2 }, status: { readyReplicas: 0, conditions: [cond('Available', 'False')] } },
      { ...meta('api', 'apps'), spec: { replicas: 1 }, status: { readyReplicas: 0, conditions: [cond('Available', 'False')] } },
      { ...meta('off', 'apps'), spec: { replicas: 0 }, status: { conditions: [cond('Available', 'False')] } },
    ],
    cronJobs: [
      { ...meta('pi-backup', 'backup'), spec: { schedule: '17 2 * * *' }, status: { lastSuccessfulTime: ago(60 * 24 * 6) } },
      { ...meta('fine', 'backup'), spec: { schedule: '17 2 * * *' }, status: { lastSuccessfulTime: ago(60 * 10) } },
      { ...meta('late', 'backup'), spec: { schedule: '0 * * * *' }, status: { lastSuccessfulTime: ago(60 * 5) } },
      { ...meta('busy', 'backup'), spec: { schedule: '0 * * * *' }, status: { lastSuccessfulTime: ago(60 * 5) } },
      { ...meta('paused', 'backup'), spec: { schedule: '0 * * * *', suspend: true } },
      { ...meta('odd', 'backup'), spec: { schedule: 'not a schedule' } },
    ],
    jobs: [
      job('pi-backup-3', 'pi-backup', 'failed', 60 * 10, 'backup', 'BackoffLimitExceeded'),
      job('pi-backup-2', 'pi-backup', 'failed', 60 * 34),
      job('pi-backup-1', 'pi-backup', 'complete', 60 * 24 * 6),
      job('fine-1', 'fine', 'complete', 60 * 10),
      job('busy-1', 'busy', 'running', 3),
    ],
    nodes: [
      { ...meta('pi', undefined), status: { conditions: [cond('Ready', 'True'), cond('DiskPressure', 'True'), cond('MemoryPressure', 'False')] } },
      { ...meta('gone', undefined), status: { conditions: [cond('Ready', 'Unknown')] } },
    ],
    externalSecrets: [
      { ...meta('aemtli-vapid'), status: { conditions: [cond('Ready', 'False', 'could not get secret data from provider')] } },
      { ...meta('fine'), status: { conditions: [cond('Ready', 'True')] } },
      { ...meta('new') },
    ],
    probes: [{ url: 'https://goose.example', ok: true, status: 302 }, { url: 'https://board.example', ok: false, status: 530 }, { url: 'https://down.example', ok: false, error: 'ENOTFOUND' }],
  }, NOW);

  assert.deepEqual(problems.map(p => p.key), [
    'argo/pi-backup', 'argo/aemtli',
    'pod/apps/Deployment/web', 'pod/apps/StatefulSet/db', 'pod/apps/Pod/stuck',
    'deployment/apps/api',
    'cronjob/backup/pi-backup', 'cronjob/backup/late',
    'node/pi/DiskPressure', 'node/gone/Ready',
    'externalsecret/aemtli/aemtli-vapid',
    'probe/https://board.example', 'probe/https://down.example',
  ]);
  const by = Object.fromEntries(problems.map(p => [p.key, p]));
  assert.deepEqual(by['argo/pi-backup'].remedy, { action: 'refresh', namespace: 'argocd', app: 'pi-backup' });
  assert.deepEqual(by['pod/apps/Deployment/web'].remedy, { action: 'restart', namespace: 'apps', deployment: 'web' });
  assert.equal(by['pod/apps/StatefulSet/db'].remedy, undefined, 'an image that cannot be pulled waits for a fix in git');
  assert.equal(by['pod/apps/StatefulSet/db'].summary, 'StatefulSet apps/db: ImagePullBackOff');
  assert.equal(by['cronjob/backup/pi-backup'].summary, 'CronJob backup/pi-backup: the last 2 runs failed (BackoffLimitExceeded)');
  assert.equal(by['cronjob/backup/pi-backup'].failedRuns, 2);
  assert.deepEqual(by['cronjob/backup/pi-backup'].remedy, { action: 'rerun', namespace: 'backup', cronjob: 'pi-backup' });
  assert.match(by['cronjob/backup/late'].summary, /no successful run since 2026-10-18T07:00Z/);
  assert.equal(by['node/pi/DiskPressure'].remedy, undefined);
  assert.deepEqual(by['externalsecret/aemtli/aemtli-vapid'].remedy, { action: 'resync', namespace: 'aemtli', externalsecret: 'aemtli-vapid' });
  assert.equal(by['probe/https://board.example'].summary, 'https://board.example: answered 530');
  assert.equal(by['probe/https://down.example'].summary, 'https://down.example: ENOTFOUND');
});

test('a CronJob that never succeeded is judged from its birth, and one failed run reads as one', () => {
  const [p] = findProblems({
    cronJobs: [{ ...meta('fresh', 'x', { creationTimestamp: ago(60 * 30) }), spec: { schedule: '*/5 * * * *' }, status: {} }],
  }, NOW);
  assert.match(p.summary, /no successful run since/);
  const [q] = findProblems({
    cronJobs: [{ ...meta('once', 'x'), spec: { schedule: '0 3 * * *' }, status: {} }],
    jobs: [job('once-1', 'once', 'failed', 60, 'x')],
  }, NOW);
  assert.equal(q.summary, 'CronJob x/once: the last run failed');
});

const LH = 'longhorn-system';
const volume = (name, state, robustness, { pvc, created = ago(60 * 24 * 30), degraded } = {}) => ({
  ...meta(name, LH, { creationTimestamp: created }),
  status: { state, robustness, ...(degraded !== undefined ? { lastDegradedAt: degraded } : {}), ...(pvc ? { kubernetesStatus: { namespace: pvc[0], pvcName: pvc[1] } } : {}) },
});
const backup = (name, vol, state, hoursAgo, field = 'backupCreatedAt') => ({
  ...meta(name, LH, { labels: { 'backup-volume': vol } }),
  status: { state, volumeName: vol, [field]: ago(hoursAgo * 60) },
});
const etcdNode = (name, ready) => ({
  ...meta(name, undefined, { labels: { 'node-role.kubernetes.io/etcd': 'true' } }),
  status: { conditions: [cond('Ready', ready ? 'True' : 'False')] },
});

test('Longhorn: a degraded or faulted volume, and one without a completed backup in 36 hours', () => {
  const problems = findProblems({
    volumes: [
      volume('pvc-fine', 'attached', 'healthy', { pvc: ['budget', 'budget-data'] }),
      volume('pvc-degraded', 'attached', 'degraded', { pvc: ['kanban', 'kanban-postgres'], degraded: ago(45) }),
      // A rebuild after a reboot passes by itself.
      volume('pvc-rebuilding', 'attached', 'degraded', { degraded: ago(10) }),
      volume('pvc-unknown', 'attached', 'unknown', { degraded: '' }),
      volume('pvc-faulted', 'faulted', 'unknown'),
      volume('pvc-detached', 'detached', 'unknown'),
      volume('pvc-stale', 'attached', 'healthy', { pvc: ['apps', 'web-data'] }),
      volume('pvc-snapshot', 'attached', 'healthy'),
      volume('pvc-never', 'attached', 'healthy'),
      volume('pvc-new', 'attached', 'healthy', { created: ago(60 * 5) }),
      volume('pvc-label', 'attached', 'healthy'),
    ],
    backups: [
      backup('b0', 'pvc-rebuilding', 'Completed', 10),
      backup('b0u', 'pvc-unknown', 'Completed', 10),
      backup('b1', 'pvc-fine', 'Completed', 10),
      backup('b2', 'pvc-fine', 'Completed', 34),
      backup('b3', 'pvc-degraded', 'Completed', 10),
      backup('b4', 'pvc-stale', 'Completed', 40),
      // A newer backup that failed does not count.
      backup('b5', 'pvc-stale', 'Error', 2),
      backup('b6', 'pvc-snapshot', 'Completed', 12, 'snapshotCreatedAt'),
      backup('b7', 'pvc-detached', 'Completed', 24 * 20),
      // Named by its label only, and one with a time that does not parse.
      { ...meta('b8', LH, { labels: { 'backup-volume': 'pvc-label' } }), status: { state: 'Completed', backupCreatedAt: ago(60) } },
      { ...meta('b9', LH), status: { state: 'Completed', volumeName: 'pvc-label', backupCreatedAt: 'not a time' } },
    ],
  }, NOW);
  assert.deepEqual(problems.map(p => p.key), [
    'longhorn/volume/pvc-degraded',
    'longhorn/volume/pvc-unknown',
    'longhorn/volume/pvc-faulted',
    'longhorn/backup/pvc-stale',
    'longhorn/backup/pvc-never',
  ]);
  const by = Object.fromEntries(problems.map(p => [p.key, p]));
  assert.equal(by['longhorn/volume/pvc-degraded'].summary, 'Longhorn volume kanban/kanban-postgres: degraded');
  assert.equal(by['longhorn/volume/pvc-faulted'].summary, 'Longhorn volume pvc-faulted: faulted');
  assert.equal(by['longhorn/backup/pvc-stale'].summary, 'Longhorn volume apps/web-data: newest backup from 2026-10-16T20:00Z');
  assert.equal(by['longhorn/backup/pvc-never'].summary, 'Longhorn volume pvc-never: no completed backup');
  for (const p of problems) assert.equal(p.remedy, undefined, `${p.key} needs a human`);
});

test('etcd: fewer than three ready members is a problem; a cluster without the role is not judged', () => {
  const found = findProblems({ nodes: [etcdNode('a', true), etcdNode('b', true), etcdNode('c', false), meta('worker', undefined)] }, NOW);
  assert.deepEqual(found.map(r => r.key), ['node/c/Ready', 'node/worker/Ready', 'etcd/quorum']);
  const p = found.at(-1);
  assert.equal(p.summary, 'etcd: 2 of 3 members ready (not ready: c)');
  assert.equal(p.remedy, undefined);
  const [q] = findProblems({ nodes: [etcdNode('a', true), etcdNode('b', true)] }, NOW);
  assert.equal(q.summary, 'etcd: 2 of 3 members ready', 'a member that left the cluster counts as missing');
  assert.deepEqual(findProblems({ nodes: ['a', 'b', 'c'].map(n => etcdNode(n, true)) }, NOW), []);
  const plain = { ...meta('pi', undefined), status: { conditions: [cond('Ready', 'True')] } };
  assert.deepEqual(findProblems({ nodes: [plain] }, NOW), [], 'one node on SQLite has no etcd to judge');
});

test('health reads Longhorn in its own namespace only', async () => {
  const { api, asked } = fakeApi({
    'GET /apis/apps/v1/deployments': { items: [] },
    'GET /apis/apps/v1/replicasets': { items: [] },
    'GET /api/v1/pods': { items: [] },
    'GET /apis/batch/v1/cronjobs': { items: [] },
    'GET /apis/batch/v1/jobs': { items: [] },
    'GET /api/v1/nodes': { items: [] },
    [`GET /apis/longhorn.io/v1beta2/namespaces/${LH}/volumes`]: { items: [volume('pvc-x', 'attached', 'degraded')] },
    [`GET /apis/longhorn.io/v1beta2/namespaces/${LH}/backups`]: { items: [backup('b', 'pvc-x', 'Completed', 1)] },
  });
  const { problems, looked } = await createCluster({ api, now: () => new Date(NOW) }).health();
  assert.deepEqual(problems.map(p => p.key), ['longhorn/volume/pvc-x']);
  assert.deepEqual([looked.volumes, looked.backups], [1, 1]);
  assert.ok(!asked.some(a => /\/apis\/longhorn\.io\/v1beta2\/(volumes|backups)/.test(a.path)), 'never cluster-wide');
  await assert.rejects(() => createCluster({ api, longhornNamespace: '../x' }).health(), /namespace is not a Kubernetes name/);
});

test('a log loses what looks like a credential, in the forms logs write them', () => {
  // Built at run time, so the repository's own secret scans do not take
  // these made-up tokens for real ones.
  const GHP = `ghp_${'a1'.repeat(18)}`;
  const PAT = `github_pat_${'11ABCDEFG0'.repeat(3)}`;
  const AKIA = `AKIA${'X'.repeat(16)}`;
  const GHS = `ghs_${'b2'.repeat(18)}`;
  const ANT = `sk-ant-api03-${'c3'.repeat(14)}`;
  const AWS = `${'wJalr'.repeat(8)}`;
  const CFAT = `cfat_${'d4'.repeat(14)}`;
  const lines = {
    '"Authorization":"Bearer abc.def"': 'abc.def',
    [`Authorization: token ${GHS}`]: GHS,
    [`using ${GHP} now`]: GHP,
    [PAT]: PAT,
    [`key ${ANT} here`]: ANT,
    [`AWS_SECRET_ACCESS_KEY=${AWS}`]: AWS,
    [`id ${AKIA}`]: AKIA,
    'connecting to postgres://kanban:s3cr3t@db:5432/kanban': 's3cr3t',
    'GET https://user:pw123@example.com/x': 'pw123',
    'Set-Cookie: session=abcdef123; Path=/': 'abcdef123',
    'run --token xyz987 --verbose': 'xyz987',
    'GET /callback?code=oauthcode123&state=1': 'oauthcode123',
    'url ?X-Amz-Signature=deadbeef42 ok': 'deadbeef42',
    [CFAT]: CFAT,
  };
  for (const [line, secret] of Object.entries(lines)) assert.ok(!redact(line).includes(secret), `${line} -> ${redact(line)}`);
  // Built from parts, so neither this file nor the secret scans hold a key header.
  const [begin, end] = ['BEGIN', 'END'].map(w => `-----${w} PRIVATE ${'KEY'}-----`);
  const pem = [begin, 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', end].join('\n');
  assert.equal(redact(`before\n${pem}\nafter`), 'before\n[a private key, blanked]\nafter');
  for (const harmless of ['GET /healthz 200 3ms', 'restic: snapshot a7c7a6d3 saved', 'tokens used: 120']) assert.equal(redact(harmless), harmless);
});

test('a log loses its tokens and passwords, and keeps its end', () => {
  const text = [
    'Authorization: Bearer abc.def.ghi',
    'password=hunter2 user=me',
    '{"api_key": "sk-123", "token":"t0k"}',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U here', // gitleaks:allow (jwt.io's published example token)
  ].join('\n');
  const out = redact(text);
  for (const secret of ['abc.def.ghi', 'hunter2', 'sk-123', 't0k', 'eyJhbGciOiJIUzI1NiJ9']) assert.ok(!out.includes(secret), secret);
  assert.match(out, /user=me/);
  assert.equal(redact('x'.repeat(50) + 'END', 10), 'xxxxxxxEND');
});

/** An API that answers from a table, and keeps what it was asked. */
function fakeApi(table) {
  const asked = [];
  const api = async (method, path, body, contentType) => {
    asked.push({ method, path, body, contentType });
    const key = `${method} ${path.split('?')[0]}`;
    const answer = table[key] ?? table[`${method} ${path}`];
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw new Error(`${key}: 404 not found`);
    return typeof answer === 'function' ? answer(body, path) : answer;
  };
  return { api, asked };
}

test('health reads every list, takes a missing kind as none, and looks at the public addresses', async () => {
  const { api } = fakeApi({
    'GET /apis/apps/v1/deployments': { items: [] },
    'GET /apis/apps/v1/replicasets': { items: [] },
    'GET /api/v1/pods': { items: [] },
    'GET /apis/batch/v1/cronjobs': { items: [] },
    'GET /apis/batch/v1/jobs': { items: [] },
    'GET /api/v1/nodes': { items: [meta('pi', undefined)] },
    // No Argo CD and no ESO in this cluster: 404 from the fake for both.
  });
  const fetchImpl = async url => {
    if (url.includes('down')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return { status: url.includes('bad') ? 502 : 200 };
  };
  const probes = ['https://up.example/healthz', 'https://bad.example', 'https://down.example', '?http://down.example:11434/away', '?http://bad.example:11434/broken'];
  const cluster = createCluster({ api, probes, fetchImpl, now: () => new Date(NOW) });
  const { problems, looked, outOfMemory } = await cluster.health();
  assert.deepEqual(looked, { apps: 0, deployments: 0, pods: 0, cronJobs: 0, nodes: 1, externalSecrets: 0, volumes: 0, backups: 0, probes: 5 });
  assert.deepEqual(outOfMemory, [], 'no container was killed for memory, and the list says so');
  // The optional address that does not answer is quiet; the one that answers
  // with a 5xx is a problem under its URL without the ?.
  assert.deepEqual(problems.map(p => p.summary), ['Node pi is not ready', 'https://bad.example: answered 502', 'https://down.example: ECONNREFUSED', 'http://bad.example:11434/broken: answered 502']);
  assert.equal(problems.at(-1).key, 'probe/http://bad.example:11434/broken');

  const broken = createCluster({ api: async () => { throw new Error('GET /api/v1/pods: 403 forbidden'); }, now: () => new Date(NOW) });
  await assert.rejects(() => broken.health(), /403 forbidden/, 'a refusal is not taken for an empty cluster');
});

test('logs come from a pod, a Job\'s newest pod or a Deployment\'s, blanked; events newest first', async () => {
  const { api, asked } = fakeApi({
    'GET /api/v1/namespaces/backup/pods': (b, path) => ({ items: path.includes('job-name') ? [meta('pb-old', 'backup', { creationTimestamp: ago(90) }), meta('pb-new', 'backup', { creationTimestamp: ago(10) })] : [meta('web-1', 'backup')] }),
    'GET /apis/apps/v1/namespaces/backup/deployments/web': { spec: { selector: { matchLabels: { app: 'web', tier: 'front' } } } },
    'GET /api/v1/namespaces/backup/pods/pb-new/log': 'Fatal: nothing to backup\npassword=hunter2\n',
    'GET /api/v1/namespaces/backup/pods/web-1/log': 'listening\n',
    'GET /api/v1/namespaces/backup/pods/x/log': 'x\n',
    'GET /api/v1/namespaces/backup/events': { items: [
      { lastTimestamp: ago(30), involvedObject: { kind: 'Pod', name: 'a' }, reason: 'BackOff', message: 'Back-off restarting', count: 4 },
      { lastTimestamp: ago(5), involvedObject: { kind: 'Job', name: 'b' }, reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' },
    ] },
  });
  const cluster = createCluster({ api, logNamespaces: namespaces('backup, kanban') });
  const fromJob = await cluster.logs({ namespace: 'backup', job: 'pi-backup-1', lines: 50 });
  assert.equal(fromJob.pod, 'pb-new');
  assert.equal(fromJob.log, 'Fatal: nothing to backup\npassword=[blanked]\n');
  assert.ok(asked.some(a => a.path === '/api/v1/namespaces/backup/pods?labelSelector=job-name%3Dpi-backup-1'));
  assert.ok(asked.some(a => a.path === '/api/v1/namespaces/backup/pods/pb-new/log?tailLines=50'));
  assert.equal((await cluster.logs({ namespace: 'backup', deployment: 'web' })).pod, 'web-1');
  assert.ok(asked.some(a => a.path === '/api/v1/namespaces/backup/pods?labelSelector=app%3Dweb%2Ctier%3Dfront'));
  await cluster.logs({ namespace: 'backup', pod: 'x', previous: true, container: 'restic' });
  assert.ok(asked.some(a => a.path === '/api/v1/namespaces/backup/pods/x/log?tailLines=100&previous=true&container=restic'));

  await assert.rejects(() => cluster.logs({ namespace: 'backup' }), /name a pod, a job or a deployment/);
  await assert.rejects(() => cluster.logs({ namespace: 'Backup!', pod: 'x' }), /namespace is not a Kubernetes name/);
  await assert.rejects(() => cluster.logs({ namespace: 'external-secrets', pod: 'x' }), /reading logs is not allowed in namespace external-secrets \(allowed: backup, kanban\)/);
  await assert.rejects(() => cluster.events({ namespace: 'argocd' }), /reading events is not allowed in namespace argocd/);
  await assert.rejects(() => createCluster({ api }).logs({ namespace: 'backup', pod: 'x' }), /allowed: none/, 'no list, no logs');
  await assert.rejects(() => cluster.logs({ namespace: 'backup', pod: '../x' }), /pod is not a Kubernetes name/);
  await assert.rejects(() => cluster.logs({ namespace: 'backup', pod: 'x', lines: 5000 }), /lines is a whole number/);

  const { events } = await cluster.events({ namespace: 'backup', name: 'b' });
  assert.deepEqual(events.map(e => e.reason), ['BackoffLimitExceeded', 'BackOff']);
  assert.ok(asked.some(a => a.path === '/api/v1/namespaces/backup/events?fieldSelector=type%3DWarning%2CinvolvedObject.name%3Db'));
});

test('the handgrips: restart, rerun, refresh and resync, each the patch or the Job kubectl would make', async () => {
  const cron = { metadata: { name: 'pi-backup', uid: 'u-1' }, spec: { jobTemplate: { metadata: { labels: { app: 'backup' } }, spec: { backoffLimit: 2, template: { spec: { containers: [] } } } } } };
  const { api, asked } = fakeApi({
    'PATCH /apis/apps/v1/namespaces/apps/deployments/web': {},
    'GET /apis/batch/v1/namespaces/backup/cronjobs/pi-backup': cron,
    'POST /apis/batch/v1/namespaces/backup/jobs': body => ({ metadata: { name: `${body.metadata.generateName}x1` } }),
    'PATCH /apis/argoproj.io/v1alpha1/namespaces/argocd/applications/pi-backup': {},
    'PATCH /apis/argoproj.io/v1alpha1/namespaces/argo-cd/applications/web': {},
    'PATCH /apis/external-secrets.io/v1/namespaces/aemtli/externalsecrets/aemtli-vapid': {},
  });
  const cluster = createCluster({ api, now: () => new Date(NOW), healNamespaces: namespaces('apps,aemtli'), rerunNamespaces: namespaces('backup') });
  assert.deepEqual(await cluster.restart({ namespace: 'apps', deployment: 'web' }), { restarted: 'apps/web' });
  assert.deepEqual(await cluster.rerun({ namespace: 'backup', cronjob: 'pi-backup' }), { started: 'pi-backup-heal-x1' });
  assert.deepEqual(await cluster.refresh({ app: 'pi-backup' }), { refreshed: 'argocd/pi-backup' });
  assert.deepEqual(await cluster.refresh({ namespace: 'argo-cd', app: 'web' }), { refreshed: 'argo-cd/web' });
  assert.deepEqual(await cluster.resync({ namespace: 'aemtli', externalsecret: 'aemtli-vapid' }), { resynced: 'aemtli/aemtli-vapid' });

  const [restart, , made, refresh, , resync] = asked;
  assert.equal(restart.contentType, 'application/strategic-merge-patch+json');
  assert.deepEqual(restart.body, { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': '2026-10-18T12:00:00.000Z' } } } } });
  assert.equal(made.body.metadata.generateName, 'pi-backup-heal-');
  assert.deepEqual(made.body.metadata.ownerReferences, [{ apiVersion: 'batch/v1', kind: 'CronJob', name: 'pi-backup', uid: 'u-1', controller: true, blockOwnerDeletion: true }]);
  assert.equal(made.body.metadata.annotations['aemtli.sapn.ch/healed-by'], 'cluster-watch');
  assert.deepEqual(made.body.spec, cron.spec.jobTemplate.spec);
  assert.deepEqual([refresh.contentType, refresh.body], ['application/merge-patch+json', { metadata: { annotations: { 'argocd.argoproj.io/refresh': 'hard' } } }]);
  assert.deepEqual(resync.body, { metadata: { annotations: { 'force-sync': String(NOW) } } });

  await assert.rejects(() => cluster.restart({ namespace: 'apps', deployment: 'a/b' }), /deployment is not a Kubernetes name/);
  await assert.rejects(() => cluster.restart({ namespace: 'kube-system', deployment: 'coredns' }), /a restart is not allowed in namespace kube-system/);
  await assert.rejects(() => cluster.resync({ namespace: 'external-secrets', externalsecret: 'x' }), /a resync is not allowed in namespace external-secrets/);
  await assert.rejects(() => cluster.rerun({ namespace: 'aemtli', cronjob: 'aemtli-zahlungen' }), /a rerun is not allowed in namespace aemtli \(allowed: backup\)/);
  const before = asked.length;
  await assert.rejects(() => cluster.refresh({ app: '' }), /app is not a Kubernetes name/);
  await assert.rejects(() => cluster.rerun({ namespace: 'backup', cronjob: 'UPPER' }), /cronjob is not a Kubernetes name/);
  assert.equal(asked.length, before, 'nothing refused reached the API');

  const off = fakeApi({ 'GET /apis/batch/v1/namespaces/backup/cronjobs/paused': { ...cron, spec: { ...cron.spec, suspend: true } } });
  await assert.rejects(() => createCluster({ api: off.api, rerunNamespaces: namespaces('backup') }).rerun({ namespace: 'backup', cronjob: 'paused' }), /backup\/paused is suspended/);
  assert.ok(!off.asked.some(a => a.method === 'POST'), 'and no Job was made');
});

test('the tools: names, which only read, and that each calls its method', async () => {
  const seen = [];
  const cluster = new Proxy({}, { get: (_, m) => async a => { seen.push([m, a]); return { m }; } });
  const tools = clusterTools(cluster);
  assert.deepEqual(tools.map(t => t.name), ['cluster_health', 'cluster_logs', 'cluster_events', 'cluster_logs_search', 'cluster_restart', 'cluster_rerun', 'cluster_refresh', 'cluster_resync', 'cluster_hold_reboots', 'cluster_release_reboots', 'cluster_close_node', 'cluster_open_node']);
  assert.deepEqual(tools.filter(t => t.annotations.readOnlyHint).map(t => t.name), ['cluster_health', 'cluster_logs', 'cluster_events', 'cluster_logs_search']);
  for (const t of tools) await t.run({ namespace: 'n' });
  assert.deepEqual(seen.map(([m]) => m), ['health', 'logs', 'events', 'search', 'restart', 'rerun', 'refresh', 'resync', 'hold', 'release', 'close', 'open']);
  // What the caller hands back to cluster_health reaches it.
  assert.deepEqual(seen[0][1], { namespace: 'n' });
  assert.equal(tools[0].inputSchema.properties.seen.type, 'object');

  // A cluster without a log store has no search, and the tool is not listed.
  const { api } = fakeApi({});
  const plain = createCluster({ api });
  assert.equal(plain.search, undefined);
  assert.ok(!clusterTools(plain).some(t => t.name === 'cluster_logs_search'));
  assert.ok(clusterTools(createCluster({ api, logsUrl: 'http://logs.example:8080' })).some(t => t.name === 'cluster_logs_search'));
});

test('a read that meets an API server still warming up is asked again; a write and other errors are not', async () => {
  const seen = [];
  let busy = 2;
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url === '/always') return res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'storage is (re)initializing' }));
    res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'forbidden' }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const api = createKubeApi({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: 't', retryDelayMs: 1 });
    // Two refusals and then the third answer: three asks in all.
    const ok = createServer((req, res) => {
      seen.push(req.method);
      if (busy-- > 0) return res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' }).end('{"message":"storage is (re)initializing"}');
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"items":[]}');
    });
    await new Promise(r => ok.listen(0, '127.0.0.1', r));
    try {
      const warm = createKubeApi({ baseUrl: `http://127.0.0.1:${ok.address().port}`, token: 't', retryDelayMs: 1 });
      assert.deepEqual(await warm('GET', '/apis/longhorn.io/v1beta2/namespaces/longhorn-system/backups'), { items: [] });
      assert.deepEqual(seen, ['GET', 'GET', 'GET']);
      seen.length = 0;
      busy = 1;
      await assert.rejects(() => warm('PATCH', '/x', {}), /PATCH \/x: 429/, 'a write is not repeated');
      assert.deepEqual(seen, ['PATCH']);
    } finally {
      ok.close();
    }
    seen.length = 0;
    await assert.rejects(() => api('GET', '/always'), /GET \/always: 429 storage is \(re\)initializing/, 'it gives up after three more tries');
    assert.equal(seen.length, 4);
    seen.length = 0;
    await assert.rejects(() => api('GET', '/denied'), /403 forbidden/);
    // Retry-After is honoured, as seconds or as an HTTP date. A date has whole
    // seconds only, so it names two from now to be a second away at least.
    for (const header of ['1', () => new Date(Date.now() + 2_000).toUTCString()]) {
      let once = true;
      const slow = createServer((req, res) => {
        if (once) {
          once = false;
          return res.writeHead(429, { 'content-type': 'application/json', 'retry-after': typeof header === 'function' ? header() : header }).end('{}');
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
      await new Promise(r => slow.listen(0, '127.0.0.1', r));
      try {
        const started = Date.now();
        await createKubeApi({ baseUrl: `http://127.0.0.1:${slow.address().port}`, token: 't', retryDelayMs: 1 })('GET', '/x');
        assert.ok(Date.now() - started >= 900, `waited ${Date.now() - started} ms for ${typeof header === 'function' ? 'a date' : header}`);
      } finally {
        slow.close();
      }
    }
    // A server that stays busy is given up once the waits would pass the
    // budget, even with tries left: 40 + 40 ms fit into 100, a third wait not.
    let asks = 0;
    const stubborn = createServer((req, res) => { asks++; res.writeHead(429, { 'content-type': 'application/json' }).end('{}'); });
    await new Promise(r => stubborn.listen(0, '127.0.0.1', r));
    try {
      await assert.rejects(() => createKubeApi({ baseUrl: `http://127.0.0.1:${stubborn.address().port}`, token: 't', retries: 5, retryDelayMs: 40, retryBudgetMs: 100 })('GET', '/x'), /429/);
      assert.equal(asks, 3);
    } finally {
      stubborn.close();
    }
    assert.equal(seen.length, 1, 'a refusal is not a reason to ask again');
  } finally {
    server.close();
  }
});

test('the API client sends the token and the patch type, and says what the API refused', async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body });
      if (req.url.startsWith('/log')) return res.writeHead(200, { 'content-type': 'text/plain' }).end('line one\n');
      if (req.url === '/nope') return res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'forbidden: cannot list nodes' }));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const api = createKubeApi({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'sa-token' });
    assert.deepEqual(await api('GET', '/x'), { ok: true });
    assert.equal(await api('GET', '/log?tailLines=1'), 'line one\n');
    await api('PATCH', '/p', { a: 1 }, 'application/merge-patch+json');
    await assert.rejects(() => api('GET', '/nope'), /GET \/nope: 403 forbidden: cannot list nodes/);
    assert.deepEqual(seen.map(s => [s.method, s.auth, s.type ?? null]), [['GET', 'Bearer sa-token', null], ['GET', 'Bearer sa-token', null], ['PATCH', 'Bearer sa-token', 'application/merge-patch+json'], ['GET', 'Bearer sa-token', null]]);
    assert.equal(seen[2].body, '{"a":1}');
  } finally {
    server.close();
  }
});

// --- what only shows over time ---

test('an Argo CD app is a problem when it stays degraded or progressing, not for the moment a pod is replaced', () => {
  const app = (name, health, minutes, sync = 'Synced') => ({
    ...meta(name, 'argocd'),
    status: { health: { status: health, ...(minutes === undefined ? {} : { lastTransitionTime: ago(minutes) }) }, sync: { status: sync } },
  });
  const problems = findProblems({ apps: [
    app('blip', 'Degraded', 3),
    app('edge', 'Degraded', 10),
    app('stays', 'Degraded', 11),
    app('gone', 'Missing', 11),
    app('lost', 'Unknown', 11),
    app('old-argo', 'Degraded'),
    app('rolling', 'Progressing', 29),
    app('rolling-edge', 'Progressing', 30),
    app('stuck', 'Progressing', 31),
    app('rolling-old-argo', 'Progressing'),
    app('drifted', 'Healthy', 600, 'OutOfSync'),
    app('blip-drifted', 'Degraded', 1, 'OutOfSync'),
  ] }, NOW);
  assert.deepEqual(problems.map(p => p.summary), [
    'Argo CD app stays: Degraded, Synced',
    'Argo CD app gone: Missing, Synced',
    'Argo CD app lost: Unknown, Synced',
    'Argo CD app old-argo: Degraded, Synced',
    'Argo CD app stuck: Progressing for over 30 minutes, Synced',
    'Argo CD app drifted: Healthy, OutOfSync',
    'Argo CD app blip-drifted: Degraded, OutOfSync',
  ]);
  const by = Object.fromEntries(problems.map(p => [p.key, p]));
  assert.equal(by['argo/stays'].since, ago(11), 'since when, for whoever says how long');
  assert.equal('since' in by['argo/old-argo'], false);
  assert.deepEqual(by['argo/stuck'].remedy, { action: 'refresh', namespace: 'argocd', app: 'stuck' });
});

test('a Deployment without a pod is a problem after five minutes, not while one pod is replaced', () => {
  const dep = (name, minutes) => ({
    ...meta(name, 'apps'), spec: { replicas: 1 },
    status: { readyReplicas: 0, conditions: [{ type: 'Available', status: 'False', ...(minutes === undefined ? {} : { lastTransitionTime: ago(minutes) }) }] },
  });
  const problems = findProblems({ deployments: [dep('moving', 2), dep('edge', 5), dep('down', 6), dep('undated')] }, NOW);
  assert.deepEqual(problems.map(p => p.key), ['deployment/apps/down', 'deployment/apps/undated']);
  // Since when, for whoever says how long, and for what churn explains.
  assert.deepEqual(problems.map(p => p.since), [ago(6), undefined]);
  assert.equal('since' in problems[1], false);
});

test('a CronJob problem says why Kubernetes gave up, when the last good run was and how many are missing since', () => {
  const cron = (name, schedule, lastSuccessfulTime, extra = {}) => ({
    ...meta(name, 'chores', extra), spec: { schedule }, status: lastSuccessfulTime ? { lastSuccessfulTime } : {},
  });
  const failed = (name, of, created, reason, startTime) => ({
    ...meta(name, 'chores', { creationTimestamp: created, ownerReferences: [{ kind: 'CronJob', name: of }] }),
    status: { ...(startTime ? { startTime } : {}), conditions: [{ type: 'Failed', status: 'True', ...(reason ? { reason, message: `because ${reason}` } : {}) }] },
  });
  const by = Object.fromEntries(findProblems({
    cronJobs: [
      // NOW is 2026-10-18 12:00 UTC: three nights went by since the last good one.
      cron('nightly', '10 2 * * *', '2026-10-15T02:10:49Z'),
      cron('said-so', '10 2 * * *', '2026-10-17T02:10:49Z'),
      cron('never', '10 2 * * *', undefined, { creationTimestamp: '2026-10-16T09:00:00Z' }),
      cron('late', '0 * * * *', '2026-10-18T07:00:40Z'),
      cron('often', '*/5 * * * *', undefined, { creationTimestamp: '2026-10-17T00:00:00Z' }),
      cron('slow', '10 2 * * *', '2026-10-16T02:10:49Z'),
    ],
    jobs: [
      failed('nightly-3', 'nightly', '2026-10-18T02:10:00Z', 'BackoffLimitExceeded', '2026-10-18T02:10:01Z'),
      failed('nightly-2', 'nightly', '2026-10-17T02:10:00Z', 'BackoffLimitExceeded'),
      failed('slow-2', 'slow', '2026-10-18T02:10:00Z', 'DeadlineExceeded'),
      failed('slow-1', 'slow', '2026-10-17T02:10:00Z', 'BackoffLimitExceeded'),
      failed('said-so-2', 'said-so', '2026-10-18T02:10:00Z', 'PodFailurePolicy'),
      failed('never-1', 'never', '2026-10-18T02:10:00Z'),
    ],
  }, NOW).map(p => [p.name, p]));

  assert.deepEqual([by.nightly].map(p => p.key), ['cronjob/chores/nightly']);
  const nightly = { ...by.nightly };
  delete nightly.key;
  assert.deepEqual(nightly, {
    kind: 'CronJob', namespace: 'chores', name: 'nightly', job: 'nightly-3',
    summary: 'CronJob chores/nightly: the last 2 runs failed (because BackoffLimitExceeded)',
    failedRuns: 2, reason: 'BackoffLimitExceeded', startedAt: '2026-10-18T02:10:01Z',
    lastSuccess: '2026-10-15T02:10:49Z', missedRuns: 3,
    remedy: { action: 'rerun', namespace: 'chores', cronjob: 'nightly' },
  });
  // A pod that ended with a code the Job's policy names: the chore failed and said so.
  assert.deepEqual([by['said-so'].reason, by['said-so'].missedRuns, by['said-so'].startedAt], ['PodFailurePolicy', 1, '2026-10-18T02:10:00Z']);
  // The reason is the last run's. It ran out of time; the run before it lost
  // its pods, which is not what a longer deadline is given for.
  assert.deepEqual([by.slow.reason, by.slow.failedRuns, by.slow.job], ['DeadlineExceeded', 2, 'slow-2']);
  // Never a good run: nothing to name, and the runs count from its birth.
  assert.deepEqual(['reason' in by.never, 'lastSuccess' in by.never, by.never.missedRuns], [false, false, 2]);
  // Not failed, only missing: the same two facts.
  assert.deepEqual([by.late.lastSuccess, by.late.missedRuns, 'job' in by.late], ['2026-10-18T07:00:40Z', 3, false]);
  // Counted up to a hundred, which says "long" well enough.
  assert.equal(by.often.missedRuns, 100);
});

test('a run that is known to have failed is missing at once, and a schedule that cannot be read gives no count', () => {
  const cron = (name, schedule, minutes) => ({ ...meta(name, 'chores'), spec: { schedule }, status: { lastSuccessfulTime: ago(minutes) } });
  const by = Object.fromEntries(findProblems({
    cronJobs: [
      // Every quarter of an hour, and NOW is 12:00: good at 11:31, and the run of 11:45 failed.
      cron('quarter', '*/15 * * * *', 29),
      // Good at 11:16, and the runs of 11:30 and 11:45 failed.
      cron('twice', '*/15 * * * *', 44),
      // Daily at three and good at seven. A run by hand failed just now: no slot went by.
      cron('by-hand', '0 3 * * *', 300),
      // A day of the week by its name is more than the parser reads.
      cron('named', '0 2 * * mon', 300),
    ],
    jobs: [
      job('quarter-1', 'quarter', 'failed', 15, 'chores'),
      job('twice-2', 'twice', 'failed', 15, 'chores'),
      job('twice-1', 'twice', 'failed', 30, 'chores'),
      job('by-hand-1', 'by-hand', 'failed', 5, 'chores'),
      job('named-1', 'named', 'failed', 5, 'chores'),
    ],
  }, NOW).map(p => [p.name, p]));
  // The slot of 12:00 is due and not missing yet; the one whose Job failed is, within the hour too.
  assert.deepEqual([by.quarter.failedRuns, by.quarter.missedRuns], [1, 1]);
  assert.deepEqual([by.twice.failedRuns, by.twice.missedRuns], [2, 2]);
  assert.deepEqual([by['by-hand'].failedRuns, by['by-hand'].missedRuns], [1, 0]);
  // No count is not the same as none missing.
  assert.deepEqual([by.named.failedRuns, 'missedRuns' in by.named, by.named.lastSuccess], [1, false, ago(300)]);
});

const set = (name, deployment, minutesAgo, at = NOW) => ({
  metadata: { name, namespace: 'apps', creationTimestamp: new Date(at - minutesAgo * 60_000).toISOString(), ownerReferences: [{ kind: 'Deployment', name: deployment }] },
});
/** A pod of a workload, made `minutes` after NOW (before it when negative). */
const made = (name, owner, minutes, { revision, taken, deleting, phase = 'Running', namespace = 'apps' } = {}) => ({
  metadata: {
    name, namespace, creationTimestamp: new Date(NOW + minutes * 60_000).toISOString(),
    ownerReferences: owner ? [{ kind: owner[0], name: owner[1], controller: true }] : undefined,
    ...(revision ? { labels: { 'controller-revision-hash': revision } } : {}),
    ...(deleting ? { deletionTimestamp: new Date(NOW).toISOString() } : {}),
  },
  status: { phase, ...(taken ? { conditions: [{ type: 'DisruptionTarget', status: 'True', reason: taken }] } : {}) },
});
const after = minutes => NOW + minutes * 60_000;
/** What the watch does between two looks: keep the memory as JSON. */
const kept = seen => JSON.parse(JSON.stringify(seen));

test('pods of one workload replaced again and again are churn, counted across looks through the memory handed back', () => {
  const replicaSets = [set('web-7f', 'web', 60 * 24)];
  const web = ['ReplicaSet', 'web-7f'];
  // Three looks ten minutes apart, and each finds another pod where the last one was.
  let look = findChurn({ pods: [made('web-7f-a', web, -5)], replicaSets }, undefined, NOW);
  assert.deepEqual(look.problems, []);
  assert.deepEqual(look.seen, { 'apps/Deployment/web@web-7f': { born: NOW - 24 * 60 * 60_000, size: 1, pods: { [`web-7f-a@${after(-5)}`]: after(-5) } } });
  look = findChurn({ pods: [made('web-7f-b', web, 7)], replicaSets }, kept(look.seen), after(10));
  assert.deepEqual(look.problems, []);
  look = findChurn({ pods: [made('web-7f-c', web, 18, { taken: 'EvictionByEvictionAPI' })], replicaSets }, kept(look.seen), after(20));
  assert.deepEqual(look.problems, [{
    key: 'churn/apps/Deployment/web', kind: 'Deployment', namespace: 'apps', name: 'web',
    summary: 'Deployment apps/web: its pods keep being replaced (3 in the last hour)',
    replaced: 3, reasons: ['EvictionByEvictionAPI'],
  }]);
  assert.equal(look.moved.get('apps/Deployment/web'), 3);

  // The same look without the memory sees one young pod and nothing in it.
  assert.deepEqual(findChurn({ pods: [made('web-7f-c', web, 18)], replicaSets }, undefined, after(20)).problems, []);

  // The reason a pod gave stays known after the pod is gone, as long as the churn lasts.
  look = findChurn({ pods: [made('web-7f-d', web, 28)], replicaSets }, kept(look.seen), after(30));
  assert.deepEqual([look.problems[0].replaced, look.problems[0].reasons], [4, ['EvictionByEvictionAPI']]);

  // An hour of quiet later the pods are old, the problem is gone and so is the memory.
  look = findChurn({ pods: [made('web-7f-d', web, 28)], replicaSets }, kept(look.seen), after(89));
  assert.deepEqual([look.problems, look.seen], [[], {}]);
  // A pod made exactly an hour ago is out, one made a second later is in.
  const edge = findChurn({ pods: [made('web-7f-e', web, -60), made('web-7f-f', web, -59.99)], replicaSets }, undefined, NOW);
  assert.deepEqual(Object.keys(edge.seen['apps/Deployment/web@web-7f'].pods), [`web-7f-f@${after(-59.99)}`]);
  // One second earlier the youngest pod still counted.
  const before = findChurn({ pods: [], replicaSets }, { 'apps/Deployment/web@web-7f': { born: 0, size: 1, pods: { 'p@1': NOW - 60 * 60_000 + 1000, 'q@2': NOW - 60 * 60_000 } } }, NOW);
  assert.deepEqual(Object.keys(before.seen['apps/Deployment/web@web-7f'].pods), ['p@1']);
});

test('a rollout is not churn: pods of a new pod template count from the workload\'s size up', () => {
  const api = ['ReplicaSet', 'api-new'];
  // Three pods of a template made ten minutes ago, for a Deployment of three.
  const rollout = findChurn({ pods: [made('api-new-a', api, -9), made('api-new-b', api, -8), made('api-new-c', api, -7)], replicaSets: [set('api-new', 'api', 10)] }, undefined, NOW);
  assert.deepEqual(rollout.problems, []);
  assert.equal(rollout.moved.get('apps/Deployment/api'), 0);

  // Three deploys of one pod in an hour are three rollouts.
  const one = ['a', 'b', 'c'].map(x => set(`one-${x}`, 'one', 50));
  let look = findChurn({ pods: [made('one-a-1', ['ReplicaSet', 'one-a'], -40)], replicaSets: one }, undefined, NOW);
  look = findChurn({ pods: [made('one-b-1', ['ReplicaSet', 'one-b'], -20)], replicaSets: one }, kept(look.seen), NOW);
  look = findChurn({ pods: [made('one-c-1', ['ReplicaSet', 'one-c'], -2)], replicaSets: one }, kept(look.seen), NOW);
  assert.deepEqual([look.problems, look.moved.get('apps/Deployment/one')], [[], 0]);

  // A new template whose pods are then taken again and again is both: the
  // first pod is the rollout, the next three are not.
  const pods = ['a', 'b', 'c', 'd'].map((x, i) => made(`one-c-${x}`, ['ReplicaSet', 'one-c'], -30 + i * 5, { deleting: i < 3 }));
  const both = findChurn({ pods, replicaSets: one }, undefined, NOW);
  assert.deepEqual(both.problems.map(p => [p.key, p.replaced]), [['churn/apps/Deployment/one', 3]]);
  assert.deepEqual(findChurn({ pods: pods.slice(1), replicaSets: one }, undefined, NOW).problems, [], 'two are not yet churn');
});

test('the pods of a rollout stay its rollout when their pod template is no longer new', () => {
  // Three deploys of one pod, the templates 55 minutes old and the pods a little younger.
  const replicaSets = ['a', 'b', 'c'].map(x => set(`one-${x}`, 'one', 55));
  const c = ['ReplicaSet', 'one-c'];
  const pods = [
    made('one-a-1', ['ReplicaSet', 'one-a'], -49, { deleting: true }),
    made('one-b-1', ['ReplicaSet', 'one-b'], -47, { deleting: true }),
    made('one-c-1', c, -45),
  ];
  let look = findChurn({ pods, replicaSets }, undefined, NOW);
  assert.deepEqual([look.problems, look.moved.get('apps/Deployment/one')], [[], 0]);
  // Which of the pods are the rollout is remembered with them: the oldest, this many.
  assert.deepEqual(look.seen['apps/Deployment/one@one-c'], { born: NOW - 55 * 60_000, size: 1, rollout: 1, pods: { [`one-c-1@${after(-45)}`]: after(-45) } });

  // Ten minutes later the templates are over an hour old, the pods are not,
  // and nothing else has happened: the same three rollouts.
  look = findChurn({ pods: [pods[2]], replicaSets }, kept(look.seen), after(10));
  assert.deepEqual([look.problems, look.moved.get('apps/Deployment/one'), look.last.has('apps/Deployment/one')], [[], 0, false]);
  assert.equal(look.seen['apps/Deployment/one@one-a'].rollout, 1);

  // A pod that replaces the last one after that is no rollout, and three of them are churn.
  look = findChurn({ pods: [made('one-c-2', c, 11)], replicaSets }, kept(look.seen), after(12));
  assert.deepEqual([look.problems, look.moved.get('apps/Deployment/one'), look.last.get('apps/Deployment/one')], [[], 1, after(11)]);
  look = findChurn({ pods: [made('one-c-3', c, 12, { deleting: true }), made('one-c-4', c, 13)], replicaSets }, kept(look.seen), after(14));
  assert.deepEqual(look.problems.map(p => [p.key, p.replaced]), [['churn/apps/Deployment/one', 3]]);
  // The rollout's pod goes when it is an hour old, and its mark with it: the three still count.
  assert.deepEqual([look.seen['apps/Deployment/one@one-c'].rollout, Object.keys(look.seen['apps/Deployment/one@one-c'].pods).length], [1, 4]);
  look = findChurn({ pods: [made('one-c-4', c, 13)], replicaSets }, kept(look.seen), after(16));
  assert.deepEqual(['rollout' in look.seen['apps/Deployment/one@one-c'], look.moved.get('apps/Deployment/one')], [false, 3]);

  // A memory that marks no rollout, as an earlier version wrote it, is read
  // as before: a template that is still new has its rollout.
  const old = findChurn({ pods: [], replicaSets }, { 'apps/Deployment/one@one-c': { born: NOW - 55 * 60_000, size: 1, pods: { 'x@1': after(-45), 'y@2': after(-5) } } }, NOW);
  assert.deepEqual([old.moved.get('apps/Deployment/one'), old.seen['apps/Deployment/one@one-c'].rollout], [1, 1]);
});

test('churn is measured against the size of the workload: more than twice its pods in an hour', () => {
  const replicaSets = [set('big-5c', 'big', 60 * 24)];
  const big = ['ReplicaSet', 'big-5c'];
  const pods = n => Array.from({ length: n }, (_, i) => made(`big-5c-${i}`, big, -50 + i, { deleting: i >= 3 }));
  // Three pods, and three of them replaced twice: a node drained twice does that.
  assert.deepEqual(findChurn({ pods: pods(6), replicaSets }, undefined, NOW).problems, []);
  const seven = findChurn({ pods: pods(7), replicaSets }, undefined, NOW);
  assert.deepEqual(seven.problems.map(p => p.summary), ['Deployment apps/big: its pods keep being replaced (7 in the last hour)']);
  // The size is what the workload has now; when it has nothing for a moment, what it had last.
  const none = findChurn({ pods: [], replicaSets }, kept(seven.seen), after(1));
  assert.equal(none.seen['apps/Deployment/big@big-5c'].size, 3);
  assert.deepEqual(none.problems.map(p => p.replaced), [7]);
  // A pod that ended does not count as one it has, but as one that was there.
  const ended = findChurn({ pods: [made('big-5c-x', big, -3, { phase: 'Failed' }), made('big-5c-y', big, -2, { phase: 'Succeeded' }), made('big-5c-z', big, -1)], replicaSets }, undefined, NOW);
  assert.deepEqual([ended.seen['apps/Deployment/big@big-5c'].size, ended.moved.get('apps/Deployment/big')], [1, 3]);
});

test('a workload of twenty pods churns with forty-one replaced, in one look or remembered across three', () => {
  const replicaSets = [set('big-5c', 'big', 60 * 24)];
  const big = ['ReplicaSet', 'big-5c'];
  // Pod i was made i minutes after the first, and the twenty from `first` on are there now.
  const pods = (n, first = 0) => Array.from({ length: n }, (_, i) => made(`big-5c-${i}`, big, -50 + i, { deleting: i < first || i >= first + 20 }));
  assert.deepEqual(findChurn({ pods: pods(40), replicaSets }, undefined, NOW).problems, []);
  const one = findChurn({ pods: pods(41), replicaSets }, undefined, NOW);
  assert.deepEqual(one.problems.map(p => p.summary), ['Deployment apps/big: its pods keep being replaced (41 in the last hour)']);

  // Three looks, each at the twenty pods of the moment. What the first two saw is remembered.
  let look = findChurn({ pods: pods(20).slice(0, 20), replicaSets }, undefined, NOW);
  look = findChurn({ pods: pods(40, 20).slice(20), replicaSets }, kept(look.seen), NOW);
  assert.deepEqual([look.problems, look.moved.get('apps/Deployment/big')], [[], 40]);
  look = findChurn({ pods: pods(41, 21).slice(21), replicaSets }, kept(look.seen), NOW);
  assert.deepEqual(look.problems.map(p => p.replaced), [41]);
  // Remembered are as many as it takes to see that, the oldest first, and not every pod there ever was.
  const more = findChurn({ pods: pods(45, 25).reverse(), replicaSets }, undefined, NOW);
  assert.deepEqual([more.problems[0].replaced, Object.keys(more.seen['apps/Deployment/big@big-5c'].pods).length], [45, 41]);
  assert.equal(`big-5c-40@${after(-10)}` in more.seen['apps/Deployment/big@big-5c'].pods, true);
  assert.equal(`big-5c-41@${after(-9)}` in more.seen['apps/Deployment/big@big-5c'].pods, false);
});

test('a workload that was scaled up and down again did not churn: it is measured against the largest size it had in the hour', () => {
  const replicaSets = [set('web-7f', 'web', 60 * 24)];
  const web = ['ReplicaSet', 'web-7f'];
  const key = 'apps/Deployment/web@web-7f';
  const first = made('web-7f-a', web, -60 * 24);
  const added = ['b', 'c', 'd'].map(x => made(`web-7f-${x}`, web, -2));
  // From one pod to four: three new pods of an old template, and four are there.
  let look = findChurn({ pods: [first, ...added], replicaSets }, undefined, NOW);
  assert.deepEqual([look.problems, look.seen[key].size, 'was' in look.seen[key]], [[], 4, false]);
  // And back to one. The three are remembered, and so is that there were four.
  look = findChurn({ pods: [first], replicaSets }, kept(look.seen), after(10));
  assert.deepEqual([look.problems, look.seen[key].size, look.seen[key].was], [[], 1, [[4, after(10)]]]);

  // The one pod that is left is then taken three times. Six new pods in the
  // hour are no churn for the four there were.
  for (const [minute, name] of [[20, 'e'], [30, 'f'], [40, 'g']]) {
    look = findChurn({ pods: [made(`web-7f-${name}`, web, minute)], replicaSets }, kept(look.seen), after(minute + 5));
  }
  assert.deepEqual([look.problems, look.moved.get('apps/Deployment/web'), look.seen[key].was], [[], 6, [[4, after(10)]]]);
  // An hour after it shrank it is measured against the one pod it has: the three are churn.
  look = findChurn({ pods: [made('web-7f-g', web, 40)], replicaSets }, kept(look.seen), after(71));
  assert.deepEqual([look.problems.map(p => p.replaced), 'was' in look.seen[key]], [[3], false]);

  // Scaled down in steps, each size is remembered until it is an hour old,
  // and one that a larger and later one covers is not.
  const recent = { [`web-7f-b@${after(-2)}`]: after(-2) };
  const steps = findChurn({ pods: [first], replicaSets }, { [key]: { born: 0, size: 4, was: [[5, after(-50)], [9, after(-70)]], pods: recent } }, NOW);
  assert.deepEqual(steps.seen[key].was, [[5, after(-50)], [4, NOW]]);
  assert.deepEqual(findChurn({ pods: [first], replicaSets }, kept(steps.seen), after(10)).seen[key].was, [[4, NOW]]);
  const covered = findChurn({ pods: [first], replicaSets }, { [key]: { born: 0, size: 1, was: [[3, after(-30)], [4, after(-10)], [4, after(-20)]], pods: recent } }, NOW);
  assert.deepEqual(covered.seen[key].was, [[4, after(-10)]]);
  // Four sizes are remembered, the largest: a fifth step down is not, and neither is a fifth that is handed in.
  const four = [[9, after(-40)], [8, after(-30)], [7, after(-20)], [6, after(-10)]];
  assert.deepEqual(findChurn({ pods: [first], replicaSets }, { [key]: { born: 0, size: 5, was: four, pods: recent } }, NOW).seen[key].was, four);
  assert.deepEqual(findChurn({ pods: [first], replicaSets }, { [key]: { born: 0, size: 1, was: [...four.slice(1), [5, after(-5)], [9, after(-1)]], pods: recent } }, NOW).seen[key].was, [...four.slice(1), [5, after(-5)]]);
  // With no pod for a moment it keeps the size it had, and that is no step down.
  const none = findChurn({ pods: [], replicaSets }, { [key]: { born: 0, size: 4, pods: recent } }, NOW);
  assert.deepEqual([none.seen[key].size, 'was' in none.seen[key]], [4, false]);
});

test('a StatefulSet\'s pod counts each time it is made again, and a DaemonSet\'s template is as old as its oldest pod', () => {
  const db = ['StatefulSet', 'db'];
  let look = { seen: undefined };
  const counts = [];
  for (const minute of [-40, -30, -20, -10]) {
    look = findChurn({ pods: [made('db-0', db, minute, { revision: 'db-6c9' })] }, look.seen && kept(look.seen), NOW);
    counts.push(look.moved.get('apps/StatefulSet/db'));
  }
  // Nothing says how old its pod template is, so the first new pod could be a rollout.
  assert.deepEqual(counts, [0, 1, 2, 3]);
  assert.deepEqual(look.problems.map(p => p.key), ['churn/apps/StatefulSet/db']);
  assert.deepEqual(Object.keys(look.seen), ['apps/StatefulSet/db@db-6c9']);

  // One pod of an agent on four nodes is taken three times; its siblings are
  // old, so the template is, and nine would be churn for four pods.
  const agent = ['DaemonSet', 'agent'];
  const nodes = ['a', 'b', 'c'].map(x => made(`agent-${x}`, agent, -60 * 24, { revision: '5d' }));
  const moving = ['x', 'y', 'z'].map((x, i) => made(`agent-${x}`, agent, -30 + i * 10, { revision: '5d', deleting: i < 2 }));
  const daemon = findChurn({ pods: [...nodes, ...moving] }, undefined, NOW);
  assert.deepEqual([daemon.problems, daemon.moved.get('apps/DaemonSet/agent'), daemon.seen['apps/DaemonSet/agent@5d'].size], [[], 3, 4]);
  // A new revision on every node is its rollout.
  const rolled = findChurn({ pods: ['a', 'b', 'c', 'd'].map(x => made(`agent-${x}`, agent, -5, { revision: '6e' })) }, undefined, NOW);
  assert.equal(rolled.moved.get('apps/DaemonSet/agent'), 0);
  // A pod without the label is still its workload's.
  assert.deepEqual(Object.keys(findChurn({ pods: [made('db-0', db, -1)] }, undefined, NOW).seen), ['apps/StatefulSet/db@']);
});

test('what is no workload is not counted, and a memory that is not one is not believed', () => {
  const replicaSets = [set('web-7f', 'web', 60 * 24), { metadata: { name: 'bare-1', namespace: 'apps', creationTimestamp: ago(600) } }];
  const pods = [
    made('job-pod', ['Job', 'backup-1'], -1),
    made('alone', null, -1),
    made('bare-1-a', ['ReplicaSet', 'bare-1'], -1),
    made('orphan', ['ReplicaSet', 'not-listed'], -1),
    { ...made('undated', ['ReplicaSet', 'web-7f'], -1), metadata: { name: 'undated', namespace: 'apps', ownerReferences: [{ kind: 'ReplicaSet', name: 'web-7f', controller: true }] } },
    made('web-7f-later', ['ReplicaSet', 'web-7f'], 5),
    made('db-0', ['StatefulSet', 'db'], -1, { revision: 'not a revision' }),
    made('web-7f-odd', ['ReplicaSet', 'web-7f'], -1, { taken: 'not a reason!' }),
  ];
  const look = findChurn({ pods, replicaSets }, undefined, NOW);
  // Only the last one is a pod of a workload made within the hour; a pod from after "now" is not counted, a reason that is none is not kept.
  assert.deepEqual(look.seen, { 'apps/Deployment/web@web-7f': { born: NOW - 24 * 60 * 60_000, size: 2, pods: { [`web-7f-odd@${after(-1)}`]: after(-1) } } });

  for (const junk of ['a string', 7, null, [{ pods: {} }], true]) assert.deepEqual(findChurn({}, junk, NOW).seen, {});
  const t = NOW - 1000;
  const believed = findChurn({}, {
    'apps/Deployment/web@web-7f': {
      born: 'yesterday', size: -1,
      pods: { 'p@1': t, 'future@2': NOW + 5, 'old@3': NOW - 2 * 60 * 60_000, 'text@4': 'soon', [`${'x'.repeat(401)}`]: t },
      why: ['Fine', 'not fine!', 7, 'A', 'B', 'C', 'D'],
    },
    'apps/Deployment/big@big-5c': {
      born: 5, size: 3.5, pods: { 'q@1': t }, why: 'none', rollout: -3,
      was: [[4, t], [2000, t], [3, 'soon'], 'x', [5, NOW + 5], [6, NOW - 2 * 60 * 60_000], [1, t], [4.5, t], [7]],
    },
    'apps/Deployment/huge@x': { size: 1001, pods: { 'q@1': t }, was: 'four', rollout: 2.5 },
    'apps/Deployment/marked@x': { born: 5, size: 1, rollout: 7, pods: { 'q@1': t, 'r@2': t } },
    'apps/Deployment/ahead@x': { born: 5, size: 1, rollout: 1, pods: { 'future@1': NOW + 5, 'q@2': t } },
    '../../etc/passwd@x': { pods: { 'q@1': t } },
    'apps/Job/backup@x': { pods: { 'q@1': t } },
    'apps/Deployment/nothing@x': null,
    'apps/Deployment/text@x': 'pods',
    'apps/Deployment/empty@x': { pods: {} },
    'apps/Deployment/list@x': { pods: ['q@1'] },
    'apps/Deployment/none@x': {},
  }, NOW);
  assert.deepEqual(believed.seen, {
    'apps/Deployment/web@web-7f': { born: null, size: 1, rollout: 1, pods: { 'p@1': t }, why: ['Fine', 'A', 'B', 'C'] },
    'apps/Deployment/big@big-5c': { born: 5, size: 1, was: [[4, t]], pods: { 'q@1': t } },
    'apps/Deployment/huge@x': { born: null, size: 1, rollout: 1, pods: { 'q@1': t } },
    'apps/Deployment/marked@x': { born: 5, size: 1, rollout: 2, pods: { 'q@1': t, 'r@2': t } },
    'apps/Deployment/ahead@x': { born: 5, size: 1, rollout: 1, pods: { 'q@2': t } },
  });
  // A template of unknown age is taken for a new one: one pod of it is no replacement.
  assert.equal(believed.moved.get('apps/Deployment/web'), 0);
  // A rollout has as many pods as are remembered at most, and a pod from
  // after now is no pod of it that went.
  assert.deepEqual([believed.moved.get('apps/Deployment/marked'), believed.moved.get('apps/Deployment/ahead')], [0, 0]);

  // The memory has an end: so many workloads, so many pods of each, so many in all.
  const many = Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`apps/Deployment/w${i}@r`, { born: 0, size: 1, pods: Object.fromEntries(Array.from({ length: 50 }, (_, j) => [`p${j}@1`, t])) }]));
  const bounded = findChurn({}, many, NOW);
  const sizes = Object.values(bounded.seen).map(g => Object.keys(g.pods).length);
  assert.ok(sizes.every(n => n === 40), 'forty pods of a workload at most');
  assert.equal(sizes.length, 50, 'and two thousand in all');
  assert.equal(bounded.moved.size, 50, 'which is all that is read of a memory, too');
  // A workload of one pod that is in the cluster and had fifty new pods is counted, and remembered up to forty.
  const live = findChurn({ pods: Array.from({ length: 50 }, (_, i) => made(`web-7f-${i}`, ['ReplicaSet', 'web-7f'], -1, { deleting: i > 0 })), replicaSets }, undefined, NOW);
  assert.deepEqual([live.moved.get('apps/Deployment/web'), Object.keys(live.seen['apps/Deployment/web@web-7f'].pods).length], [50, 40]);

  // More workloads than the memory takes back: all are counted in this
  // look, and what is handed out is what comes back whole with the next.
  const crowd = Array.from({ length: 401 }, (_, i) => ({ set: set(`w${i}-1`, `w${i}`, 60 * 24), pod: made(`w${i}-1-a`, ['ReplicaSet', `w${i}-1`], -1) }));
  const full = findChurn({ pods: crowd.map(w => w.pod), replicaSets: crowd.map(w => w.set) }, undefined, NOW);
  assert.deepEqual([full.moved.size, Object.keys(full.seen).length], [401, 400]);
  assert.deepEqual(findChurn({}, kept(full.seen), NOW).seen, full.seen);
});

/** A workload of one pod that was replaced `times` times, as one look shows it. */
const churning = (name, times) => ({
  replicaSets: [set(`${name}-1`, name, 60 * 24)],
  pods: Array.from({ length: times }, (_, i) => made(`${name}-1-${i}`, ['ReplicaSet', `${name}-1`], -30 + i, { deleting: i > 0 })),
});
const together = (...parts) => ({ pods: parts.flatMap(p => p.pods), replicaSets: parts.flatMap(p => p.replicaSets) });

test('three workloads churning at once are one problem of the cluster, and each of them a detail under it', () => {
  const two = findChurn(together(churning('a', 3), churning('b', 4), churning('calm', 2)), undefined, NOW);
  assert.deepEqual(two.problems.map(p => [p.key, p.under]), [['churn/apps/Deployment/a', undefined], ['churn/apps/Deployment/b', undefined]]);

  const three = findChurn(together(churning('b', 4), churning('c', 5), churning('a', 3), churning('calm', 2)), undefined, NOW);
  assert.deepEqual(three.problems[0], {
    key: 'churn/cluster', kind: 'Cluster', name: 'cluster',
    summary: 'Cluster: the pods of 3 workloads keep being replaced (12 in the last hour)', replaced: 12, workloads: 3,
  });
  assert.deepEqual(three.problems.slice(1).map(p => [p.key, p.under, p.replaced]), [
    ['churn/apps/Deployment/a', 'churn/cluster', 3], ['churn/apps/Deployment/b', 'churn/cluster', 4], ['churn/apps/Deployment/c', 'churn/cluster', 5],
  ]);
});

test('churn explains a Deployment that lost its pod when one was taken, and nothing else', () => {
  // Unavailable for so many minutes. The last pod of a workload that churned
  // three times was made 28 minutes ago, of one that did twice 29.
  const down = (name, minutes) => ({
    key: `deployment/apps/${name}`, kind: 'Deployment', namespace: 'apps', name, summary: `Deployment apps/${name}: 0 of 1 ready`,
    ...(minutes === undefined ? {} : { since: ago(minutes) }),
  });
  const crash = { key: 'pod/apps/Deployment/a', kind: 'Deployment', namespace: 'apps', name: 'a', pod: 'a-1-9', summary: 'Deployment apps/a: CrashLoopBackOff' };
  const problems = [down('a', 28), down('calm', 29), down('still', 28), crash];

  const one = findChurn(together(churning('a', 3), churning('calm', 2)), undefined, NOW);
  assert.deepEqual([one.last.get('apps/Deployment/a'), one.last.get('apps/Deployment/calm')], [after(-28), after(-29)]);
  assert.deepEqual(underChurn(problems, one), [{ ...down('a', 28), under: 'churn/apps/Deployment/a' }, down('calm', 29), down('still', 28), crash]);

  // While the whole cluster churns, a Deployment one of whose pods was taken
  // is explained too; one whose pods nobody touched is down for its own reason.
  const rolled = { replicaSets: [set('rolled-2', 'rolled', 5)], pods: [made('rolled-2-a', ['ReplicaSet', 'rolled-2'], -4)] };
  // One pod of it was taken forty minutes ago, and a new pod template came five minutes ago.
  const mixed = {
    replicaSets: [set('mixed-1', 'mixed', 60 * 24), set('mixed-2', 'mixed', 5)],
    pods: [made('mixed-1-a', ['ReplicaSet', 'mixed-1'], -40, { deleting: true }), made('mixed-2-a', ['ReplicaSet', 'mixed-2'], -4)],
  };
  const all = findChurn(together(churning('a', 3), churning('b', 3), churning('c', 3), churning('calm', 2), churning('still', 0), rolled, mixed), undefined, NOW);
  assert.deepEqual(underChurn(problems, all).map(p => p.under), ['churn/apps/Deployment/a', 'churn/cluster', undefined, undefined]);
  // A rollout is no pod that was taken.
  assert.deepEqual(underChurn([down('rolled', 4)], all), [down('rolled', 4)]);
  assert.deepEqual([all.moved.get('apps/Deployment/mixed'), all.last.get('apps/Deployment/mixed')], [1, after(-40)]);
  assert.deepEqual(underChurn([down('mixed', 4), down('mixed', 40)], all).map(p => p.under), [undefined, 'churn/cluster']);

  // A pod that was replaced before the Deployment became unavailable does
  // not explain why it is: it may be a quota that lets no pod be made. That
  // holds while the cluster churns and while the Deployment itself does.
  assert.deepEqual(underChurn([down('calm', 20), down('a', 20)], all).map(p => p.under), [undefined, undefined]);
  // The replacement is made in the second the pod is taken, and the
  // Deployment may say so up to a minute later.
  assert.deepEqual(underChurn([down('calm', 28.5), down('calm', 28), down('calm', 27.9)], all).map(p => p.under), ['churn/cluster', 'churn/cluster', undefined]);
  // One replaced since explains it too, and one that does not say since when is not explained.
  assert.deepEqual(underChurn([down('calm', 45), down('calm')], all).map(p => p.under), ['churn/cluster', undefined]);

  // Without churn nothing is touched.
  const quiet = findChurn(together(churning('calm', 2)), undefined, NOW);
  assert.equal(underChurn(problems, quiet), problems);
});

/** A time as Kubernetes writes it, to the second. */
const stamped = minutes => ago(minutes).replace('.000Z', 'Z');
const killed = minutes => ({ terminated: { reason: 'OOMKilled', exitCode: 137, finishedAt: stamped(minutes) } });
const ended = (reason, minutes) => ({ terminated: { reason, exitCode: reason === 'Completed' ? 0 : 1, finishedAt: stamped(minutes) } });
/** A container's status: how it stands, how it ended the time before, and how often it was started again. */
const box = (name, { state = { running: {} }, before, restarts = 0 } = {}) => ({ name, restartCount: restarts, state, ...(before ? { lastState: before } : {}) });
const holds = (name, owner, containers, { namespace = 'apps', phase = 'Running', init } = {}) => ({
  ...meta(name, namespace, { ownerReferences: owner ? [{ kind: owner[0], name: owner[1], controller: true }] : undefined }),
  status: { phase, containerStatuses: containers, ...(init ? { initContainerStatuses: init } : {}) },
});

test('a container killed for memory in the last day is listed once, under the workload or the CronJob it belongs to', () => {
  const replicaSets = [set('web-7f', 'web', 60 * 24)];
  const jobs = [
    job('nightly-1', 'nightly', 'failed', 60 * 9, 'chores'),
    // A Job nobody made on a schedule, and one that has the name of the
    // CronJob's Job in another namespace and belongs to something else.
    meta('once', 'chores'),
    meta('nightly-1', 'apps', { ownerReferences: [{ kind: 'Workflow', name: 'flow' }] }),
    meta('twice', 'chores'),
  ];
  const pods = [
    // Three pods of one Deployment whose container was killed. Each was
    // started again and runs: the kill stands in its last state. The newest
    // is listed, wherever in the list it comes.
    holds('web-7f-c', ['ReplicaSet', 'web-7f'], [box('app', { before: killed(120), restarts: 9 }), box('other', { before: ended('Error', 10), restarts: 1 })]),
    holds('web-7f-a', ['ReplicaSet', 'web-7f'], [box('app', { before: killed(30), restarts: 3 }), box('sidecar')]),
    // Another container of the same Deployment is an entry of its own.
    holds('web-7f-b', ['ReplicaSet', 'web-7f'], [box('app', { before: killed(90), restarts: 1 }), box('sidecar', { before: killed(200), restarts: 2 })]),
    // A Job's pod is not started again: the kill is how it stands, and the
    // pod has ended. It is listed under the CronJob that made the Job.
    holds('nightly-1-x', ['Job', 'nightly-1'], [box('backup', { state: killed(60 * 9) })], { namespace: 'chores', phase: 'Failed' }),
    holds('nightly-1-y', ['Job', 'nightly-1'], [box('main', { state: killed(60 * 10) })], { phase: 'Failed' }),
    // An init container, in a pod that made it on the second try and is done.
    holds('once-x', ['Job', 'once'], [box('main', { state: ended('Completed', 50) })], {
      namespace: 'chores', phase: 'Succeeded', init: [box('fetch', { state: ended('Completed', 55), before: killed(58), restarts: 1 })],
    }),
    // Killed, started again and killed again: the later of the two.
    holds('twice-x', ['Job', 'twice'], [box('main', { state: killed(15), before: killed(20), restarts: 1 })], { namespace: 'chores', phase: 'Failed' }),
    // A pod of its own.
    holds('alone', undefined, [box('c', { before: killed(5), restarts: 7 })]),
    // A day ago to the minute is no longer the last day; a minute less is.
    holds('db-0', ['StatefulSet', 'db'], [box('early', { before: killed(60 * 24), restarts: 1 }), box('late', { before: killed(60 * 24 - 1), restarts: 1 })]),
    // A kill without a time that can be read is not placed in the last day.
    holds('odd-0', ['StatefulSet', 'odd'], [
      box('soon', { before: { terminated: { reason: 'OOMKilled', finishedAt: 'soon' } } }),
      box('never', { before: { terminated: { reason: 'OOMKilled', finishedAt: null } } }),
      box('nothing', { before: { terminated: { reason: 'OOMKilled' } } }),
    ]),
    // A pod that has not said anything about itself yet.
    meta('fresh', 'apps'),
  ];
  const entry = (namespace, kind, name, container, pod, minutes, restarts) => ({
    key: `oom/${namespace}/${kind}/${name}/${container}`, kind, namespace, name, pod, container, at: stamped(minutes), restarts,
  });
  assert.deepEqual(findOutOfMemory({ pods, replicaSets, jobs }, NOW), [
    entry('apps', 'Pod', 'alone', 'c', 'alone', 5, 7),
    entry('chores', 'Job', 'twice', 'main', 'twice-x', 15, 1),
    entry('apps', 'Deployment', 'web', 'app', 'web-7f-a', 30, 3),
    entry('chores', 'Job', 'once', 'fetch', 'once-x', 58, 1),
    entry('apps', 'Deployment', 'web', 'sidecar', 'web-7f-b', 200, 2),
    entry('chores', 'CronJob', 'nightly', 'backup', 'nightly-1-x', 60 * 9, 0),
    entry('apps', 'Job', 'nightly-1', 'main', 'nightly-1-y', 60 * 10, 0),
    entry('apps', 'StatefulSet', 'db', 'late', 'db-0', 60 * 24 - 1, 1),
  ]);
  // The time is the one Kubernetes wrote, as it wrote it.
  assert.equal(findOutOfMemory({ pods, replicaSets, jobs }, NOW)[0].at, '2026-10-18T11:55:00Z');
  // Nothing to look at is nothing found.
  assert.deepEqual(findOutOfMemory({}, NOW), []);
});

test('of the containers killed for memory the newest twenty are listed, newest first', () => {
  // Twenty-five pods, the one killed longest ago first.
  const pods = Array.from({ length: 25 }, (_, i) => holds(`p${i}`, undefined, [box('c', { before: killed(100 - i) })]));
  const listed = findOutOfMemory({ pods }, NOW);
  assert.deepEqual(listed.map(o => o.name), Array.from({ length: 20 }, (_, i) => `p${24 - i}`));
  // Two that were killed in the same second stand in the order of their keys, however they are listed.
  const same = ['b', 'a', 'c'].map(name => holds(name, undefined, [box('c', { before: killed(7) })]));
  assert.deepEqual(findOutOfMemory({ pods: same }, NOW).map(o => o.key), ['oom/apps/Pod/a/c', 'oom/apps/Pod/b/c', 'oom/apps/Pod/c/c']);
});

test('health lists what was killed for memory next to the problems, and makes no problem of it', async () => {
  const { api } = fakeApi({
    'GET /apis/apps/v1/deployments': { items: [] },
    'GET /apis/apps/v1/replicasets': { items: [set('web-7f', 'web', 60 * 24)] },
    'GET /api/v1/pods': {
      items: [
        // Runs again since it was killed, and the Job was done by a second pod.
        holds('web-7f-a', ['ReplicaSet', 'web-7f'], [box('app', { before: killed(30), restarts: 3 })]),
        holds('nightly-1-x', ['Job', 'nightly-1'], [box('backup', { state: killed(60 * 9) })], { namespace: 'chores', phase: 'Failed' }),
      ],
    },
    'GET /apis/batch/v1/cronjobs': { items: [{ ...meta('nightly', 'chores'), spec: { schedule: '10 2 * * *' }, status: { lastSuccessfulTime: ago(60 * 9) } }] },
    'GET /apis/batch/v1/jobs': { items: [job('nightly-1', 'nightly', 'complete', 60 * 9 + 5, 'chores')] },
    'GET /api/v1/nodes': { items: [{ ...meta('pi', undefined), status: { conditions: [cond('Ready', 'True')] } }] },
  });
  const cluster = createCluster({ api, now: () => new Date(NOW) });
  const answer = await cluster.health();
  // The watch pushes every problem, and nothing here is wrong now.
  assert.deepEqual(answer.problems, []);
  assert.deepEqual(answer.outOfMemory, [
    { key: 'oom/apps/Deployment/web/app', kind: 'Deployment', namespace: 'apps', name: 'web', pod: 'web-7f-a', container: 'app', at: stamped(30), restarts: 3 },
    { key: 'oom/chores/CronJob/nightly/backup', kind: 'CronJob', namespace: 'chores', name: 'nightly', pod: 'nightly-1-x', container: 'backup', at: stamped(60 * 9), restarts: 0 },
  ]);
  // The tool hands the list out with the rest, and says what it is.
  const tool = clusterTools(cluster).find(t => t.name === 'cluster_health');
  assert.deepEqual(Object.keys(await tool.run({})), ['problems', 'settle', 'outOfMemory', 'looked', 'seen']);
  assert.match(tool.description, /"outOfMemory"/);
  assert.match(tool.description, /"reason"/);
});

test('health hands out its memory, takes it back, and so sees the churn no single look shows', async () => {
  const lists = { pods: [], deployments: [] };
  let at = NOW;
  const { api } = fakeApi({
    'GET /apis/apps/v1/deployments': () => ({ items: lists.deployments }),
    'GET /apis/apps/v1/replicasets': { items: [set('web-7f', 'web', 60 * 24)] },
    'GET /api/v1/pods': () => ({ items: lists.pods }),
    'GET /apis/batch/v1/cronjobs': { items: [] },
    'GET /apis/batch/v1/jobs': { items: [] },
    'GET /api/v1/nodes': { items: [] },
  });
  const cluster = createCluster({ api, now: () => new Date(at) });
  const tool = clusterTools(cluster).find(t => t.name === 'cluster_health');

  lists.pods = [made('web-7f-a', ['ReplicaSet', 'web-7f'], -5)];
  let answer = await tool.run({});
  assert.deepEqual([answer.problems, Object.keys(answer.seen)], [[], ['apps/Deployment/web@web-7f']]);
  assert.equal('moved' in answer, false);

  at = after(10);
  lists.pods = [made('web-7f-b', ['ReplicaSet', 'web-7f'], 7)];
  answer = await tool.run({ seen: kept(answer.seen) });
  assert.deepEqual(answer.problems, []);

  // The third pod in twenty minutes, and the Deployment has been without one for six.
  at = after(20);
  lists.pods = [made('web-7f-c', ['ReplicaSet', 'web-7f'], 18)];
  lists.deployments = [{ ...meta('web', 'apps'), spec: { replicas: 1 }, status: { readyReplicas: 0, conditions: [{ type: 'Available', status: 'False', lastTransitionTime: new Date(after(14)).toISOString() }] } }];
  answer = await tool.run({ seen: kept(answer.seen) });
  assert.deepEqual(answer.problems.map(p => [p.key, p.under]), [['deployment/apps/web', 'churn/apps/Deployment/web'], ['churn/apps/Deployment/web', undefined]]);

  // Asked without the memory, the same cluster shows a Deployment that is down and no more.
  assert.deepEqual((await cluster.health()).problems.map(p => [p.key, p.under]), [['deployment/apps/web', undefined]]);
});

// --- the log store ---

/**
 * A log store that speaks the part of VictoriaLogs' query API the search
 * uses: a form POST to /select/logsql/query, answered with one JSON object a
 * line. `answer` gets the form and returns the rows, or a status and a text.
 */
async function fakeStore(answer) {
  const asked = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const form = Object.fromEntries(new URLSearchParams(body));
      asked.push({ method: req.method, path: req.url, type: req.headers['content-type'], form });
      const out = answer(form, req);
      if (out.redirect) return res.writeHead(302, { location: out.redirect }).end();
      // A store that sends exactly this much and then keeps the line open.
      if (out.held !== undefined) return res.writeHead(out.status ?? 200, { 'content-type': 'text/plain' }).write(out.held);
      if (out.status) return res.writeHead(out.status, { 'content-type': 'text/plain' }).end(out.text ?? '');
      res.writeHead(200, { 'content-type': 'application/stream+json' });
      // A store that never stops sending, until the caller hangs up.
      if (out.endless) {
        const more = () => { if (!res.destroyed) res.write(out.endless, () => setImmediate(more)); };
        return more();
      }
      res.end(out.raw ?? out.map(row => `${JSON.stringify(row)}\n`).join(''));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { asked, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}
const searching = (store, extra = {}) => createCluster({ api: fakeApi({}).api, now: () => new Date(NOW), logNamespaces: namespaces('aemtli,backup'), logsUrl: store.url, ...extra });

test('a log search asks the store for one namespace and a bounded time, and hands out the lines oldest first, blanked', async () => {
  // Built at run time, so the repository's own secret scans do not take it for a real one.
  const token = `ghp_${'a1'.repeat(18)}`;
  const store = await fakeStore(() => [
    { _time: '2026-10-18T11:59:58.5Z', _msg: 'third', pod: 'web-1', container: 'web', namespace: 'aemtli', node: 'pi' },
    { _time: '2026-10-18T11:59:58Z', _msg: `second, with password=hunter2 and ${token}`, pod: 'web-1' },
    { _time: '2026-10-18T11:59:58.123456789Z', _msg: 'between', pod: 'web-1' },
    { _time: '2026-10-18T11:20:00Z', _msg: 'first' },
  ]);
  try {
    const cluster = searching(store);
    const found = await cluster.search({ namespace: 'aemtli', query: 'error or "connection refused"' });
    assert.deepEqual(found, {
      namespace: 'aemtli', from: '2026-10-18T11:00:00.000Z', to: '2026-10-18T12:00:00.000Z',
      lines: [
        { time: '2026-10-18T11:20:00Z', line: 'first' },
        { time: '2026-10-18T11:59:58Z', pod: 'web-1', line: 'second, with password=[blanked] and [a token, blanked]' },
        { time: '2026-10-18T11:59:58.123456789Z', pod: 'web-1', line: 'between' },
        { time: '2026-10-18T11:59:58.5Z', pod: 'web-1', container: 'web', line: 'third' },
      ],
    });
    // The namespace is not in the query, where a query could talk its way
    // around it: the store gets it as a filter of its own.
    assert.deepEqual(store.asked, [{
      method: 'POST', path: '/select/logsql/query', type: 'application/x-www-form-urlencoded',
      form: {
        query: 'error or "connection refused"', start: '2026-10-18T11:00:00.000Z', end: '2026-10-18T12:00:00.000Z',
        limit: '100', timeout: '20s', extra_filters: '{"namespace":"aemtli"}',
      },
    }]);

    // A time range of the caller's, everything in it, and a store that names the namespace otherwise.
    const other = searching({ ...store, url: `${store.url}/logs/` }, { logsNamespaceField: 'kubernetes.namespace_name' });
    await other.search({ namespace: 'backup', start: '2026-10-17T12:00:00Z', end: '2026-10-18T12:00:00Z', limit: 200 });
    assert.equal(store.asked[1].path, '/logs/select/logsql/query');
    assert.deepEqual(store.asked[1].form, {
      query: '*', start: '2026-10-17T12:00:00.000Z', end: '2026-10-18T12:00:00.000Z',
      limit: '200', timeout: '20s', extra_filters: '{"kubernetes.namespace_name":"backup"}',
    });
    // An end alone looks back an hour from it.
    await cluster.search({ namespace: 'aemtli', end: '2026-10-18T03:00:00Z' });
    assert.deepEqual([store.asked[2].form.start, store.asked[2].form.end], ['2026-10-18T02:00:00.000Z', '2026-10-18T03:00:00.000Z']);

    // Through the tool, as the watch calls it.
    const tool = clusterTools(cluster).find(t => t.name === 'cluster_logs_search');
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.deepEqual(tool.inputSchema.required, ['namespace']);
    assert.equal((await tool.run({ namespace: 'aemtli', query: 'first' })).lines.length, 4);
    assert.equal(store.asked.at(-1).form.query, 'first', 'and the query went to the store');
  } finally {
    await store.close();
  }
});

test('a log search refuses what it may not read or cannot bound, before it asks the store', async () => {
  const store = await fakeStore(() => []);
  try {
    const cluster = searching(store);
    const refused = [
      [{ namespace: 'external-secrets' }, /searching logs is not allowed in namespace external-secrets \(allowed: aemtli, backup\)/, 403],
      [{ namespace: 'aemtli" or namespace:"argocd' }, /namespace is not a Kubernetes name/, 400],
      [{}, /namespace is not a Kubernetes name/, 400],
      [{ namespace: 'aemtli', query: '' }, /query is LogsQL/, 400],
      [{ namespace: 'aemtli', query: '   ' }, /query is LogsQL/, 400],
      [{ namespace: 'aemtli', query: 'x'.repeat(1001) }, /up to 1000 characters/, 400],
      [{ namespace: 'aemtli', query: ['*'] }, /query is LogsQL/, 400],
      [{ namespace: 'aemtli', limit: 0 }, /limit is a whole number from 1 to 200/, 400],
      [{ namespace: 'aemtli', limit: 201 }, /limit is a whole number from 1 to 200/, 400],
      [{ namespace: 'aemtli', limit: 1.5 }, /limit is a whole number/, 400],
      [{ namespace: 'aemtli', limit: '5' }, /limit is a whole number/, 400],
      [{ namespace: 'aemtli', start: 'yesterday' }, /start is a time such as/, 400],
      [{ namespace: 'aemtli', end: 'soon' }, /end is a time such as/, 400],
      [{ namespace: 'aemtli', start: 2026 }, /start is a time such as/, 400],
      [{ namespace: 'aemtli', start: '2026-10-18T12:00:00Z', end: '2026-10-18T11:00:00Z' }, /start is before end/, 400],
      [{ namespace: 'aemtli', start: '2026-10-18T11:00:00Z', end: '2026-10-18T11:00:00Z' }, /start is before end/, 400],
      [{ namespace: 'aemtli', start: '2026-10-17T11:59:59Z' }, /24 hours at most/, 400],
      [{ namespace: 'aemtli', start: '2026-10-01T00:00:00Z', end: '2026-10-03T00:00:00Z' }, /24 hours at most/, 400],
    ];
    for (const [args, message, status] of refused) {
      await assert.rejects(() => cluster.search(args), err => message.test(err.message) && err.status === status, JSON.stringify(args).slice(0, 80));
    }
    assert.deepEqual(store.asked, [], 'the store was never asked');
    // Exactly a day is allowed.
    await cluster.search({ namespace: 'aemtli', start: '2026-10-17T12:00:00Z' });
    assert.equal(store.asked.length, 1);
    // Without a list of namespaces there is nothing to search.
    await assert.rejects(() => createCluster({ api: fakeApi({}).api, logsUrl: store.url }).search({ namespace: 'aemtli' }), /allowed: none/);
  } finally {
    await store.close();
  }

  // An address that is none, or that carries a password, is refused when the server starts.
  const api = fakeApi({}).api;
  const withPassword = ['http://', ['reader', 'word'].join(':'), '@', 'logs.example:8080'].join('');
  for (const logsUrl of ['logs.example:8080', 'not an address', 'ftp://logs.example', 'file:///var/log', withPassword]) {
    assert.throws(() => createCluster({ api, logsUrl }), /CLUSTER_LOGS_URL is/, logsUrl.slice(0, 12));
  }
  assert.throws(() => createCluster({ api, logsUrl: 'http://logs.example', logsNamespaceField: 'namespace" or "x' }), /CLUSTER_LOGS_NAMESPACE_FIELD is not a field name/);
  assert.doesNotThrow(() => createCluster({ api, logsNamespaceField: 'not checked without a store!' }));
});

test('a log search returns the newest 200 lines and 64 KB at most, each line cut after it was blanked', async () => {
  const second = i => new Date(NOW - (1000 - i) * 1000).toISOString();
  let rows = Array.from({ length: 300 }, (_, i) => ({ _time: second(i), _msg: `line ${i}` }));
  const store = await fakeStore(() => rows);
  try {
    const cluster = searching(store);
    // A store that returns more than was asked for is cut all the same.
    const few = await cluster.search({ namespace: 'aemtli', limit: 5 });
    assert.deepEqual(few.lines.map(l => l.line), ['line 295', 'line 296', 'line 297', 'line 298', 'line 299']);
    assert.equal(few.cut, 'the newest 5 of the 300 the store returned');
    const most = await cluster.search({ namespace: 'aemtli', limit: 200 });
    assert.deepEqual([most.lines.length, most.lines[0].line, most.lines.at(-1).line], [200, 'line 100', 'line 299']);
    rows = rows.slice(0, 5);
    assert.equal('cut' in await cluster.search({ namespace: 'aemtli', limit: 5 }), false, 'nothing was cut, nothing is said');

    // Long lines: each is cut to 2000 characters, and the answer to 64 KB.
    rows = Array.from({ length: 150 }, (_, i) => ({ _time: second(i), _msg: `${String(i).padStart(3, '0')} ${'x'.repeat(5000)}` }));
    const long = await cluster.search({ namespace: 'aemtli', limit: 200 });
    assert.ok(long.lines.every(l => l.line.length === 2000));
    assert.ok(Buffer.byteLength(JSON.stringify(long.lines)) <= 64 * 1024, 'within 64 KB');
    assert.ok(long.lines.length >= 30 && long.lines.length < 35, `${long.lines.length} lines of 2 KB fit`);
    assert.equal(long.lines.at(-1).line.slice(0, 3), '149', 'and they are the newest');
    assert.equal(long.cut, `the newest ${long.lines.length} of the 150 the store returned`);

    // A token that the cut would halve is blanked before, not left as a half no pattern knows.
    const jwt = ['eyJ' + 'a'.repeat(20), 'b'.repeat(30), 'c'.repeat(30)].join('.');
    rows = [{ _time: second(1), _msg: `${'y'.repeat(1970)} ${jwt} end` }];
    const [halved] = (await cluster.search({ namespace: 'aemtli' })).lines;
    assert.equal(halved.line.length, 1991);
    assert.ok(halved.line.endsWith(' [a JWT, blanked] end') && !halved.line.includes('eyJ'));

    // A pod and a container are names, and cut as such.
    rows = [{ _time: second(1), _msg: 'm', pod: 'p'.repeat(300), container: 'c'.repeat(300) }];
    const [named] = (await cluster.search({ namespace: 'aemtli' })).lines;
    assert.deepEqual([named.pod.length, named.container.length], [253, 253]);
    // They are fields of the store all the same, and a query can put a log
    // line into them: blanked like one, before the cut.
    const token = `ghp_${'d4'.repeat(18)}`;
    rows = [{ _time: second(1), _msg: 'm', pod: `password=hunter2 ${'p'.repeat(300)}`, container: `c ${token}` }];
    const [filled] = (await cluster.search({ namespace: 'aemtli' })).lines;
    assert.deepEqual([filled.pod.slice(0, 20), filled.pod.length, filled.container], ['password=[blanked] p', 253, 'c [a token, blanked]']);
    // So is the time: it is handed out when it is one as the store writes
    // it, down to its nanoseconds, and left out when a query made something
    // else of it.
    rows = [
      { _time: second(1), _msg: 'dated' },
      { _time: '2026-10-18T11:59:58.123456789Z', _msg: 'to the nanosecond' },
      { _time: token, _msg: 'a token for a time' },
      { _time: `${second(2)} and ${token}`, _msg: 'a time and more' },
      { _time: 7, _msg: 'a number' },
      { _msg: 'none' },
      { _time: '2026-10-18T13:59:58+02:00', _msg: 'not in UTC, which is not how the store writes' },
    ];
    assert.deepEqual((await cluster.search({ namespace: 'aemtli' })).lines.map(l => l.time), [second(1), '2026-10-18T11:59:58.123456789Z', '', '', '', '', '']);
  } finally {
    await store.close();
  }
});

test('a log search that counts returns the rows as the query ordered them', async () => {
  const token = `ghp_${'b2'.repeat(18)}`;
  let rows = [
    { pod: 'web-1', 'count(*)': '31' },
    { pod: 'gateway-2', 'count(*)': '20' },
    { pod: `odd ${token}`, 'count(*)': '1' },
  ];
  const store = await fakeStore(() => rows);
  try {
    const found = await searching(store).search({ namespace: 'aemtli', query: 'error | stats by (pod) count() | sort by (count(*)) desc' });
    assert.deepEqual(found.lines, [
      { time: '', row: '{"pod":"web-1","count(*)":"31"}' },
      { time: '', row: '{"pod":"gateway-2","count(*)":"20"}' },
      { time: '', row: '{"pod":"odd [a token, blanked]","count(*)":"1"}' },
    ]);
    const first = await searching(store).search({ namespace: 'aemtli', limit: 2 });
    assert.deepEqual([first.lines.map(l => l.row.slice(8, 13)), first.cut], [['web-1', 'gatew'], 'the first 2 of the 3 the store returned']);

    // Counts by the hour have a time and are no log lines for that: the
    // order is the query's, by count here, and the first rows are kept.
    rows = [
      { _time: '2026-10-18T10:00:00Z', 'count(*)': '31' },
      { _time: '2026-10-18T08:00:00Z', 'count(*)': '20' },
      { _time: '2026-10-18T09:00:00Z', 'count(*)': '1' },
    ];
    const hourly = await searching(store).search({ namespace: 'aemtli', query: 'error | stats by (_time:1h) count() | sort by (count(*)) desc', limit: 2 });
    assert.deepEqual(hourly.lines, [
      { time: '2026-10-18T10:00:00Z', row: '{"_time":"2026-10-18T10:00:00Z","count(*)":"31"}' },
      { time: '2026-10-18T08:00:00Z', row: '{"_time":"2026-10-18T08:00:00Z","count(*)":"20"}' },
    ]);
    assert.equal(hourly.cut, 'the first 2 of the 3 the store returned');
    // A row's time is handed out only if it is one; the row itself is blanked.
    rows = [{ _time: token, hits: '3' }];
    assert.deepEqual((await searching(store).search({ namespace: 'aemtli' })).lines, [{ time: '', row: '{"_time":"[a token, blanked]","hits":"3"}' }]);
    // Log lines a query took the time from cannot be put in order, and keep the store's.
    rows = [{ _msg: 'b' }, { _msg: 'a' }];
    assert.deepEqual((await searching(store).search({ namespace: 'aemtli', query: '* | fields _msg' })).lines, [{ time: '', line: 'b' }, { time: '', line: 'a' }]);
  } finally {
    await store.close();
  }
});

test('a log store that refuses, breaks, sends rubbish or sends too much does not take the search with it', async () => {
  const token = `ghp_${'c3'.repeat(18)}`;
  let answer = () => ({ status: 400, text: `cannot parse query [err |]: unexpected end\n  of query; token=${token} ${'z'.repeat(5000)}` });
  const store = await fakeStore((form, req) => answer(form, req));
  try {
    const cluster = searching(store);
    // What the store says about a query helps to write a better one; blanked and cut.
    const refusal = await cluster.search({ namespace: 'aemtli', query: 'err |' }).catch(err => err);
    assert.equal(refusal.status, 400);
    assert.match(refusal.message, /^the log store answered 400: cannot parse query \[err \|\]: unexpected end of query; token=\[blanked\] z+$/);
    assert.equal(refusal.message.length, 'the log store answered 400: '.length + 300);
    answer = () => ({ status: 503 });
    await assert.rejects(() => cluster.search({ namespace: 'aemtli' }), err => err.message === 'the log store answered 503' && err.status === 502);
    // A store that sends the caller elsewhere is not followed there, though
    // lines would be waiting.
    answer = (form, req) => (req.url === '/elsewhere' ? [{ _time: '2026-10-18T11:00:00Z', _msg: 'from elsewhere' }] : { redirect: '/elsewhere' });
    await assert.rejects(() => cluster.search({ namespace: 'aemtli' }), /fetch failed/);
    assert.ok(!store.asked.some(a => a.path === '/elsewhere'));

    // Lines that are no JSON objects are skipped, the rest is kept.
    answer = () => ({ raw: 'not json\n\n"text"\n7\nnull\n{"_time":"2026-10-18T11:00:00Z","_msg":"kept"}\n{"_time":"2026-10-18T11:0' });
    assert.deepEqual((await cluster.search({ namespace: 'aemtli' })).lines, [{ time: '2026-10-18T11:00:00Z', line: 'kept' }]);

    // A store that sends without end where three lines were asked for: read
    // up to four megabytes, and then the search hangs up.
    const line = `${JSON.stringify({ _time: '2026-10-18T11:00:00Z', _msg: 'm'.repeat(950) })}\n`;
    answer = () => ({ endless: line.repeat(50) });
    const flood = await cluster.search({ namespace: 'aemtli', limit: 3 });
    const read = Number(/of the (\d+) the store returned/.exec(flood.cut)[1]);
    assert.ok(read > 4000 && read <= Math.ceil(4 * 1024 * 1024 / line.length), `${read} lines were read`);

    // A store that sends exactly as much as is read and then keeps the line
    // open: the search has its lines and does not wait for one more piece.
    // This one would wait three seconds, not thirty.
    const impatient = searching(store, { fetchImpl: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(3_000) }) });
    const frame = JSON.stringify({ _time: '2026-10-18T11:00:00Z', _msg: '' }).length + 1;
    const kilobyte = `${JSON.stringify({ _time: '2026-10-18T11:00:00Z', _msg: 'm'.repeat(1024 - frame) })}\n`;
    answer = () => ({ held: kilobyte.repeat(4096) });
    assert.equal((await impatient.search({ namespace: 'aemtli', limit: 3 })).cut, 'the newest 3 of the 4096 the store returned');
    // The same for a refusal as long as what is read of one.
    answer = () => ({ status: 400, held: 'x'.repeat(4096) });
    await assert.rejects(() => impatient.search({ namespace: 'aemtli' }), err => err.status === 400 && /^the log store answered 400: x{300}$/.test(err.message));
  } finally {
    await store.close();
  }
  // A store that is not there.
  await assert.rejects(() => searching({ url: 'http://127.0.0.1:1' }).search({ namespace: 'aemtli' }), /fetch failed/);
});
