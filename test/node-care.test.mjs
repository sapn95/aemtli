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
