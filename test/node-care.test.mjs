import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findStuckDrivers, underLostNode, planNodes, lockOf, takesPods, HOLDER, LOCK, CLOSED, HOLD_MS } from '../src/mcp/node-care.mjs';
import { createCluster } from '../src/mcp/cluster.mjs';

const NOW = Date.parse('2026-12-30T06:00:00Z');
const ago = minutes => new Date(NOW - minutes * 60_000).toISOString();
const HOST = 'kubernetes.io/hostname';
const node = (name, { up = true, cordoned, closed, marked, taints } = {}) => ({
  metadata: { name, resourceVersion: '7', annotations: closed || marked ? { [CLOSED]: HOLDER } : {} },
  spec: { ...(cordoned || closed ? { unschedulable: true } : {}), ...(taints ? { taints } : {}) },
  status: { conditions: [{ type: 'Ready', status: up ? 'True' : 'Unknown', lastTransitionTime: ago(60) }] },
});
const LONGHORN = 'longhorn-system';
const driver = (on, { ready = false, since = ago(20), waiting, going } = {}) => ({
  metadata: { name: `driver-${on}`, namespace: 'longhorn-system', labels: { app: 'longhorn-csi-plugin' }, ...(going ? { deletionTimestamp: ago(1) } : {}) },
  spec: { nodeName: on },
  status: { conditions: [{ type: 'Ready', status: ready ? 'True' : 'False', lastTransitionTime: since }], containerStatuses: [{ state: waiting ? { waiting: { reason: waiting } } : { running: {} } }] },
});
const lock = (nodeID, { minutes = 0, ttl = HOLD_MS } = {}) => ({
  metadata: { resourceVersion: '9', annotations: { [LOCK]: JSON.stringify({ nodeID, created: ago(minutes), ...(ttl ? { TTL: ttl * 1e6 } : {}) }) } },
});
const FREE = { metadata: { resourceVersion: '9' } };
const lost = { key: 'node/b/Ready', kind: 'Node', name: 'b', summary: 'Node b is not ready' };
const stuck = { key: 'node/b/storage', kind: 'Node', name: 'b', summary: 'x' };

test('a node whose Longhorn driver stays down cannot attach volumes; a short restart and a lost node are not that', () => {
  const found = (pods, nodes = [node('b')]) => findStuckDrivers({ nodes, pods, longhornNamespace: LONGHORN }, NOW).map(p => p.key);
  assert.deepEqual(found([driver('b')]), ['node/b/storage']);
  assert.deepEqual(found([driver('b', { since: ago(2) })]), [], 'two minutes is a restart');
  assert.deepEqual(found([driver('b', { since: ago(2), waiting: 'CrashLoopBackOff' })]), ['node/b/storage'], 'a crash loop is not');
  assert.deepEqual(found([driver('b', { ready: true })]), []);
  assert.deepEqual(found([driver('b', { going: true })]), [], 'a pod on its way out says nothing');
  assert.deepEqual(found([{ ...driver('b'), metadata: { ...driver('b').metadata, namespace: 'other' } }]), [], 'a pod elsewhere with that label is not it');
  assert.deepEqual(found([]), [], 'no Longhorn, no problem');
  assert.deepEqual(found([driver('b')], [node('b', { up: false })]), [], 'the lost node is reported as lost');
});

test('kured\'s lock: free, held, run out, or unreadable', () => {
  assert.equal(lockOf(undefined, NOW), null);
  assert.equal(lockOf(FREE, NOW), null);
  assert.equal(lockOf(lock('pi', { ttl: 0, minutes: 9999 }), NOW).nodeID, 'pi', 'without a time to live it holds for good');
  assert.equal(lockOf(lock('pi', { minutes: 11 * 60 }), NOW).nodeID, 'pi');
  assert.equal(lockOf(lock('pi', { minutes: 13 * 60 }), NOW), null);
  assert.equal(lockOf({ metadata: { annotations: { [LOCK]: 'no json' } } }, NOW).nodeID, 'unreadable', 'not taken for free');
});

test('a lost node asks for a hold: when the lock is free or ours is running out, never over another holder', () => {
  const remedy = daemonSet => planNodes({ problems: [lost], nodes: [node('a'), node('b', { up: false })], daemonSet }, NOW).problems[0].remedy;
  assert.deepEqual(remedy(FREE), { action: 'hold' });
  assert.equal(remedy(undefined), undefined, 'a cluster without kured');
  assert.equal(remedy(lock('manual', { ttl: 0 })), undefined);
  assert.equal(remedy(lock(HOLDER, { minutes: 60 })), undefined, 'it still holds for long');
  assert.deepEqual(remedy(lock(HOLDER, { minutes: 7 * 60 })), { action: 'hold' }, 'renewed past the half');
});

test('a node that cannot attach volumes is closed only where that is allowed and another one takes pods', () => {
  const remedy = (nodes, mayClose = true) => planNodes({ problems: [stuck], nodes, mayClose }, NOW).problems[0].remedy;
  assert.deepEqual(remedy([node('a'), node('b')]), { action: 'close', node: 'b' });
  assert.equal(remedy([node('a'), node('b')], false), undefined);
  assert.equal(remedy([node('a'), node('b', { cordoned: true })]), undefined, 'closed already');
  for (const other of [{ up: false }, { cordoned: true }, { taints: [{ key: 'x', effect: 'NoSchedule' }] }]) {
    assert.equal(remedy([node('a', other), node('b')]), undefined, JSON.stringify(other));
  }
  assert.ok(takesPods(node('a', { taints: [{ key: 'x', effect: 'PreferNoSchedule' }] })));
});

test('what we did is taken back when its reason is gone, and only what we did', () => {
  const well = [driver('b', { ready: true })];
  const settle = more => planNodes({ problems: [], pods: well, longhornNamespace: LONGHORN, nodes: [node('a'), node('b')], mayClose: true, daemonSet: lock(HOLDER), ...more }, NOW).settle;
  assert.deepEqual(settle(), [{ action: 'release' }]);
  assert.deepEqual(settle({ daemonSet: lock('manual', { ttl: 0 }) }), [], 'a person\'s hold stays');
  assert.deepEqual(settle({ nodes: [node('a'), node('b', { up: false })] }), []);
  assert.deepEqual(settle({ volumes: [{ status: { state: 'attached', robustness: 'degraded' } }] }), [], 'the replicas are rebuilt first');
  assert.deepEqual(settle({ volumes: [{ status: { state: 'attached', robustness: 'healthy' } }, { status: { state: 'detached', robustness: 'unknown' } }] }), [{ action: 'release' }], 'a detached volume does not count');
  assert.deepEqual(settle({ nodes: [node('a'), node('b', { closed: true })] }), [{ action: 'open', node: 'b' }, { action: 'release' }]);
  assert.deepEqual(settle({ volumes: [{ status: { state: 'attached', robustness: 'unknown' } }] }), [], 'an attached volume nobody can judge');
  assert.deepEqual(settle({ volumes: [{ status: { state: 'faulted' } }] }), []);
  for (const pods of [[], [driver('b')], [driver('b', { since: ago(1) })]]) assert.deepEqual(settle({ pods, nodes: [node('a'), node('b', { closed: true })] }), [{ action: 'release' }], 'closed until its driver is ready');
  assert.deepEqual(settle({ pods: [], nodes: [node('a'), node('b', { marked: true })] })[0], { action: 'open', node: 'b' }, 'a node opened by hand loses the mark');
  assert.deepEqual(settle({ nodes: [node('a'), node('b', { cordoned: true })] }), [{ action: 'release' }], 'a person\'s cordon stays');
});

test('a lost node explains a short volume, a waiting app and a pod held to it, and no outage', () => {
  const nodes = [node('a'), node('b', { up: false })];
  const pinned = (name, values, more = {}) => ({ metadata: { name, namespace: 'n' }, spec: { affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: HOST, operator: 'In', values }] }] } } }, ...more } });
  const pods = [pinned('only-b', ['b']), pinned('a-or-b', ['a', 'b']), pinned('placed', ['b'], { nodeName: 'b' }), { metadata: { name: 'chosen', namespace: 'n' }, spec: { nodeSelector: { [HOST]: 'b' } } }, { metadata: { name: 'free', namespace: 'n' }, spec: {} }];
  const problems = [
    { key: 'v1', kind: 'Volume', summary: 'Longhorn volume n/x: degraded', since: ago(58) },
    { key: 'v0', kind: 'Volume', summary: 'Longhorn volume n/w: degraded', since: ago(90) },
    { key: 'v3', kind: 'Volume', summary: 'Longhorn volume n/z: degraded', since: ago(20) },
    { key: 'v4', kind: 'Volume', summary: 'Longhorn volume n/u: degraded' },
    { key: 'v2', kind: 'Volume', summary: 'Longhorn volume n/y: faulted' },
    { key: 'a1', kind: 'Application', summary: 'Argo CD app x: Progressing for over 30 minutes, Synced', since: ago(55) },
    { key: 'a2', kind: 'Application', summary: 'Argo CD app y: Degraded, Synced', since: ago(55) },
    ...pods.map(p => ({ key: p.metadata.name, kind: 'Deployment', namespace: 'n', pod: p.metadata.name, summary: 'Pending' })),
    { key: 'd', kind: 'Deployment', namespace: 'n', name: 'web', summary: 'no pod available' },
    { key: 'c', kind: 'Volume', summary: 'x: degraded', under: 'churn/cluster' },
  ];
  const under = Object.fromEntries(underLostNode(problems, { nodes, pods }).map(p => [p.key, p.under]));
  assert.deepEqual(Object.keys(under).filter(k => under[k] === 'node/b/Ready'), ['v1', 'a1', 'only-b', 'chosen']);
  assert.equal(under.c, 'churn/cluster');
  assert.equal(underLostNode(problems, { nodes: [node('a')], pods }), problems, 'no node is lost');
});

test('an app waits for a lost node when each pod it is short of was there or is held there, whenever it began', () => {
  const nodes = [node('a'), node('b', { up: false })];
  const isReady = { conditions: [{ type: 'Ready', status: 'True' }] };
  const pod = (name, owner, spec, status = {}) => ({ metadata: { name, namespace: 'n', owner }, spec, status });
  const held = { nodeSelector: { [HOST]: 'b' } };
  const app = (name, kinds, sync = 'Synced') => ({ metadata: { name, namespace: 'argocd' }, status: { sync: { status: sync }, resources: kinds.map(([kind, of]) => ({ kind, namespace: 'n', name: of })) } });
  const going = p => ({ ...p, metadata: { ...p.metadata, deletionTimestamp: ago(30) } });
  const late = { name: 'late', owner: { kind: 'Deployment', name: 'late' } };
  const pods = [
    // A DaemonSet: its pod on the lost node still says Running, and Ready from before.
    pod('set-a', { kind: 'DaemonSet', name: 'set' }, { nodeName: 'a' }, isReady),
    pod('set-b', { kind: 'DaemonSet', name: 'set' }, { nodeName: 'b' }, isReady),
    pod('late-1', late.owner, held),
    pod('mixed-1', { kind: 'Deployment', name: 'mixed' }, held),
    pod('mixed-2', { kind: 'Deployment', name: 'mixed' }, { nodeName: 'a' }),
    pod('free-1', { kind: 'Deployment', name: 'free' }, {}),
    // Pods that have ended are no pods an app is short of.
    pod('late-0', late.owner, { nodeName: 'a' }, { phase: 'Failed' }),
    pod('good-0', { kind: 'Deployment', name: 'good' }, { nodeName: 'b' }, { phase: 'Succeeded' }),
    pod('good-1', { kind: 'Deployment', name: 'good' }, { nodeName: 'a' }, isReady),
    // Replaced: the old pod hangs on the lost node and the new one runs.
    going(pod('moved-0', { kind: 'Deployment', name: 'moved' }, { nodeName: 'b' })),
    pod('moved-1', { kind: 'Deployment', name: 'moved' }, { nodeName: 'a' }, isReady),
    // A StatefulSet makes no new pod before the old one is gone.
    going(pod('kept-0', { kind: 'StatefulSet', name: 'kept' }, { nodeName: 'b' })),
    { metadata: { name: 'bare', namespace: 'n' }, spec: {}, status: {} },
  ];
  const overdue = { conditions: [{ type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded' }] };
  const deployment = (name, status, replicas) => ({ metadata: { name, namespace: 'n' }, spec: { replicas }, status });
  const deployments = [
    deployment('late', overdue), deployment('free', overdue), deployment('good', { readyReplicas: 1 }, 1), deployment('moved', { readyReplicas: 1 }, 1),
    // It wants a pod, and a quota lets none be made.
    deployment('unmade', {}, 1),
  ];
  const apps = [
    app('set', [['DaemonSet', 'set']]), app('late', [['Deployment', 'late']]), app('mixed', [['Deployment', 'mixed']]), app('free', [['Deployment', 'free']]),
    app('good', [['Deployment', 'good']]), app('drifted', [['Deployment', 'late']], 'OutOfSync'), app('chores', [['DaemonSet', 'set'], ['CronJob', 'x']]),
    app('moved', [['Deployment', 'moved']]), app('kept', [['StatefulSet', 'kept']]), app('unmade', [['Deployment', 'late'], ['Deployment', 'unmade']]), app('both', [['Deployment', 'late'], ['Deployment', 'good']]),
  ];
  const problem = (name, health, since = ago(10)) => ({ key: `${name}/${health}`, kind: 'Application', namespace: 'argocd', name, summary: `Argo CD app ${name}: ${health === 'Progressing' ? 'Progressing for over 30 minutes' : health}, ${apps.find(a => a.metadata.name === name)?.status.sync.status ?? 'Synced'}`, since });
  const problems = [
    ...['set', 'late', 'mixed', 'free', 'good', 'drifted', 'unknown', 'moved', 'kept', 'unmade', 'both'].map(name => problem(name, 'Progressing')),
    // It differs from git, and that is said also when it began with the loss.
    { ...problem('drifted', 'Progressing', ago(55)), key: 'drifted/early' },
    // Degraded: explained by a Deployment past its deadline, by nothing else.
    problem('late', 'Degraded'), problem('free', 'Degraded'), problem('chores', 'Degraded'), problem('late', 'Missing'),
  ];
  const under = underLostNode(problems, { nodes, pods, deployments, apps, ownerOf: p => p.metadata.owner ?? null });
  assert.deepEqual(under.filter(p => p.under).map(p => [p.key, p.under]), ['set/Progressing', 'late/Progressing', 'kept/Progressing', 'both/Progressing', 'late/Degraded'].map(key => [key, 'node/b/Ready']));
});

test('the address of a Service is explained with the Deployment of its name, and with no other', () => {
  const nodes = [node('a'), node('b', { up: false })];
  const pods = [{ metadata: { name: 'llm-1', namespace: 'llm' }, spec: { nodeSelector: { [HOST]: 'b' } } }, { metadata: { name: 'web-1', namespace: 'web' }, spec: {} }];
  const probe = name => ({ key: `probe/${name}`, kind: 'Probe', name, summary: `${name}: ECONNREFUSED` });
  const addresses = ['http://llm.llm.svc.cluster.local:8080/healthz', 'http://llm.llm.svc', 'http://llm.other.svc:8080/', 'http://other.llm.svc/', 'http://web.web.svc:80/', 'https://llm.llm.example.com/', 'no address'];
  const problems = [
    ...addresses.map(probe),
    { key: 'd1', kind: 'Deployment', namespace: 'llm', name: 'llm', pod: 'llm-1', summary: 'Pending' },
    { key: 'd2', kind: 'Deployment', namespace: 'web', name: 'web', pod: 'web-1', summary: 'Pending' },
    probe('http://busy.busy.svc/'),
    { key: 'd3', kind: 'Deployment', namespace: 'busy', name: 'busy', summary: 'Pending', under: 'churn/cluster' },
  ];
  const marked = underLostNode(problems, { nodes, pods });
  assert.equal(marked.find(p => p.name === 'http://busy.busy.svc/').under, undefined, 'churn explains the Deployment, not the address');
  const under = marked.filter(p => p.under?.startsWith('node/')).map(p => p.key);
  assert.deepEqual(under, [`probe/${addresses[0]}`, `probe/${addresses[1]}`, 'd1']);
});

test('the four writes carry the version they read, and refuse what is not theirs', async () => {
  const world = { ds: FREE, nodes: [node('a'), node('b')] };
  const asked = [];
  const api = async (method, path, body, type) => {
    if (method === 'PATCH') { asked.push([path, body, type]); return {}; }
    if (path === '/apis/apps/v1/namespaces/kured/daemonsets/kured') return world.ds;
    if (path === '/api/v1/nodes') return { items: world.nodes };
    return world.nodes.find(n => path === `/api/v1/nodes/${n.metadata.name}`);
  };
  const cluster = createCluster({ api, now: () => new Date(NOW), kured: 'kured/kured', mayClose: true });
  assert.deepEqual(await cluster.hold(), { held: '2026-12-30T18:00:00.000Z' });
  const [path, body, type] = asked.pop();
  assert.equal(path, '/apis/apps/v1/namespaces/kured/daemonsets/kured');
  assert.equal(type, 'application/merge-patch+json');
  assert.equal(body.metadata.resourceVersion, '9');
  // As kured writes it: its Go code reads the time to live as nanoseconds.
  assert.equal(body.metadata.annotations[LOCK], '{"nodeID":"aemtli-cluster-watch","metadata":{"unschedulable":false},"created":"2026-12-30T06:00:00.000Z","TTL":43200000000000}');

  world.ds = lock('pi', { ttl: 0 });
  await assert.rejects(() => cluster.hold(), /held by pi already/);
  await assert.rejects(() => cluster.release(), /not held by the cluster watch/);
  world.ds = lock(HOLDER);
  await cluster.release();
  assert.deepEqual(asked.pop()[1], { metadata: { resourceVersion: '9', annotations: { [LOCK]: null } } });

  assert.deepEqual(await cluster.close({ node: 'b' }), { closed: 'b' });
  assert.deepEqual(asked.pop().slice(0, 2), ['/api/v1/nodes/b', { metadata: { resourceVersion: '7', annotations: { [CLOSED]: HOLDER } }, spec: { unschedulable: true } }]);
  await assert.rejects(() => cluster.close({ node: 'c' }), /there is no node c/);
  await assert.rejects(() => cluster.close({ node: '../x' }), /node is not a Kubernetes name/);
  await assert.rejects(() => cluster.open({ node: 'b' }), /was not closed by the cluster watch/);
  world.nodes = [node('a', { up: false }), node('b')];
  await assert.rejects(() => cluster.close({ node: 'b' }), /no other node takes pods/);
  world.nodes = [node('a'), node('b', { cordoned: true })];
  await assert.rejects(() => cluster.close({ node: 'b' }), /cordoned already/);
  await assert.rejects(() => cluster.open({ node: 'b' }), /was not closed/, 'a person\'s cordon is not lifted');
  world.nodes = [node('a'), node('b', { closed: true })];
  await cluster.open({ node: 'b' });
  assert.deepEqual(asked.pop()[1], { metadata: { resourceVersion: '7', annotations: { [CLOSED]: null } }, spec: { unschedulable: null } });
  assert.deepEqual(asked, [], 'nothing refused was written');

  const off = createCluster({ api });
  for (const call of [() => off.hold(), () => off.release(), () => off.close({ node: 'b' }), () => off.open({ node: 'b' })]) await assert.rejects(call, { status: 403 });
  assert.throws(() => createCluster({ api, kured: 'kured' }), /namespace\/name/);
  assert.throws(() => createCluster({ api, kured: 'a/b/c' }), /namespace\/name/);
});

test('health reads kured\'s DaemonSet, plans the hold, and does without kured where there is none', async () => {
  const answers = { '/api/v1/nodes': { items: [node('a'), node('b', { up: false })] } };
  const api = async (_, path) => {
    if (path in answers) return answers[path];
    if (path.includes('/daemonsets/') || path.includes('argoproj') || path.includes('external-secrets') || path.includes('longhorn')) throw new Error(`GET ${path}: 404 not found`);
    return { items: [] };
  };
  const cluster = createCluster({ api, now: () => new Date(NOW), kured: 'kured/kured' });
  assert.equal((await cluster.health()).problems[0].remedy, undefined);
  answers['/apis/apps/v1/namespaces/kured/daemonsets/kured'] = FREE;
  assert.deepEqual((await cluster.health()).problems, [{ ...lost, remedy: { action: 'hold' } }]);
  answers['/api/v1/nodes'] = { items: [node('a'), node('b')] };
  answers['/apis/apps/v1/namespaces/kured/daemonsets/kured'] = lock(HOLDER);
  assert.deepEqual((await cluster.health()).settle, [{ action: 'release' }]);
});

test('a pod that cannot finish its deletion on a lost node is no problem of its Deployment; its replacement is judged', async () => {
  const going = (name, set, nodeName, phase = 'Pending') => ({ metadata: { name, namespace: 'n', creationTimestamp: ago(90), deletionTimestamp: ago(50), ownerReferences: [{ kind: 'ReplicaSet', name: set, controller: true }] }, spec: { nodeName }, status: { phase } });
  const fresh = (name, set, phase) => ({ metadata: { name, namespace: 'n', creationTimestamp: ago(50), ownerReferences: [{ kind: 'ReplicaSet', name: set, controller: true }] }, spec: phase === 'Running' ? { nodeName: 'a' } : {}, status: { phase } });
  const names = ['well', 'short', 'slow', 'gone', 'held'];
  const down = { conditions: [{ type: 'Available', status: 'False', lastTransitionTime: ago(50) }] };
  const lists = {
    '/apis/apps/v1/deployments': names.map(name => ({ metadata: { name, namespace: 'n', ...(name === 'gone' ? { deletionTimestamp: ago(50) } : {}) }, spec: { replicas: 1 }, status: name === 'well' ? {} : name === 'held' ? { conditions: [{ type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded' }] } : down })),
    '/apis/apps/v1/replicasets': names.map(name => ({ metadata: { name: `${name}-1`, namespace: 'n', creationTimestamp: ago(900), ownerReferences: [{ kind: 'Deployment', name }] } })),
    '/api/v1/pods': [
      going('well-old', 'well-1', 'b'), fresh('well-new', 'well-1', 'Running'),
      // The first pod of a workload speaks for it: here it must be the new one.
      going('short-old', 'short-1', 'b'), fresh('short-new', 'short-1', 'Pending'),
      // On a node that is up, a deletion that hangs is a problem.
      going('slow-old', 'slow-1', 'a'),
      going('gone-old', 'gone-1', 'b'),
      { ...fresh('held-new', 'held-1', 'Pending'), spec: { nodeSelector: { [HOST]: 'b' } } },
    ],
    '/apis/argoproj.io/v1alpha1/applications': [{ metadata: { name: 'held', namespace: 'argocd' }, status: { health: { status: 'Degraded', lastTransitionTime: ago(40) }, sync: { status: 'Synced' }, resources: [{ kind: 'Deployment', namespace: 'n', name: 'held' }] } }],
    '/api/v1/nodes': [node('a'), node('b', { up: false })],
  };
  const cluster = createCluster({ api: async (method, path) => ({ items: lists[path] ?? [] }), now: () => new Date(NOW) });
  const { problems } = await cluster.health();
  assert.deepEqual(problems.filter(p => !p.under).map(p => [p.key, p.pod]), [['pod/n/Deployment/short', 'short-new'], ['pod/n/Deployment/slow', 'slow-old'], ['node/b/Ready', undefined]]);
  assert.deepEqual(problems.filter(p => p.under).map(p => [p.key, p.under]), [['argo/held', 'node/b/Ready'], ['pod/n/Deployment/held', 'node/b/Ready']]);
});
