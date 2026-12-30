// What the watch may do itself while a node is lost or cannot attach
// volumes, and how it takes both back.
//
//   hold     keep kured from rebooting nodes: with one node down, the next
//            reboot takes a second one
//   close    cordon a node that is up but cannot attach volumes, so pods that
//            are replaced start on another one
//   release  let kured reboot again (only a hold of ours)
//   open     uncordon a node (only one closed here)
//
// Neither handgrip stops a running pod. The first two come as the remedy of
// a problem; the last two are listed as `settle` once their reason is gone.

export const HOLDER = 'aemtli-cluster-watch';
export const LOCK = 'weave.works/kured-node-lock';
export const CLOSED = 'aemtli.sapn.ch/closed-by';
const HOSTNAME = 'kubernetes.io/hostname';
// A hold runs out by itself, so a watch that dies does not keep the nodes
// from their updates for good. The watch renews it as long as it has reason.
export const HOLD_MS = 12 * 60 * 60_000;
// The driver restarts with its node. Not ready for longer than this is stuck.
const DRIVER_MS = 5 * 60_000;
// What a lost node breaks shows within this long of its loss. A volume that
// loses a replica hours later has another reason.
const AFTERMATH_MS = 15 * 60_000;
const SLACK_MS = 60_000;

const ready = node => (node.status?.conditions ?? []).some(c => c.type === 'Ready' && c.status === 'True');
const closing = node => (node.spec?.taints ?? []).some(t => ['NoSchedule', 'NoExecute'].includes(t.effect));
/** A node an ordinary pod can start on. */
export const takesPods = node => ready(node) && !node.spec?.unschedulable && !closing(node);
const marked = node => node.metadata.annotations?.[CLOSED] === HOLDER;

/** kured's lock as its DaemonSet carries it: who holds it, or null when it is free or has run out. */
export function lockOf(daemonSet, now) {
  const text = daemonSet?.metadata?.annotations?.[LOCK];
  if (!text) return null;
  let lock;
  try { lock = JSON.parse(text); } catch { return { nodeID: 'unreadable' }; }
  // kured counts the time to live in nanoseconds; none means for good.
  const ttl = Number(lock?.TTL) / 1e6;
  if (ttl > 0 && now - Date.parse(lock.created) > ttl) return null;
  return { nodeID: String(lock?.nodeID ?? 'unreadable'), ...(ttl > 0 ? { until: Date.parse(lock.created) + ttl } : {}) };
}

/** The host names a pod is held to by its spec, or null when it is free to go elsewhere. */
function heldTo(pod) {
  const chosen = pod.spec?.nodeSelector?.[HOSTNAME];
  if (chosen) return [chosen];
  const terms = pod.spec?.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms ?? [];
  const names = terms.map(t => (t.matchExpressions ?? []).find(e => e.key === HOSTNAME && e.operator === 'In')?.values);
  return names.length && names.every(Boolean) ? names.flat() : null;
}

/** The Longhorn driver's pod on a node, and its Ready condition. */
function driverOn(node, pods, namespace) {
  const pod = pods.find(p => p.metadata.namespace === namespace && p.metadata.labels?.app === 'longhorn-csi-plugin' && p.spec?.nodeName === node.metadata.name && !p.metadata.deletionTimestamp);
  return { pod, state: pod?.status?.conditions?.find(c => c.type === 'Ready') };
}

/**
 * Nodes that are up and cannot attach volumes: their Longhorn driver has not
 * been ready for five minutes, or crashes. A pod with a volume that lands
 * there hangs in ContainerCreating while another node could take it.
 */
export function findStuckDrivers({ nodes = [], pods = [], longhornNamespace }, now) {
  return nodes.filter(ready).flatMap(node => {
    const name = node.metadata.name;
    const { pod, state } = driverOn(node, pods, longhornNamespace);
    if (!state || state.status === 'True') return [];
    const crashes = (pod.status.containerStatuses ?? []).some(c => c.state?.waiting?.reason === 'CrashLoopBackOff');
    if (!crashes && !(now - Date.parse(state.lastTransitionTime) > DRIVER_MS)) return [];
    return [{ key: `node/${name}/storage`, kind: 'Node', name, summary: `Node ${name} cannot attach volumes: its Longhorn driver is not ready` }];
  });
}

/**
 * Marks what a lost node explains: a volume that became a replica short and
 * an app that began to wait when the node was lost (`since`), and a pod held
 * to nodes that are all down. A Deployment without a pod stays a problem of its own: that is an
 * outage someone notices.
 */
export function underLostNode(problems, { nodes = [], pods = [] }) {
  const gone = nodes.filter(n => !ready(n));
  if (!gone.length) return problems;
  const lost = gone.map(n => n.metadata.name);
  // The node whose loss came just before, if there is one.
  const after = p => gone.find(n => {
    const at = Date.parse(n.status?.conditions?.find(c => c.type === 'Ready')?.lastTransitionTime);
    const since = Date.parse(p.since);
    return since >= at - SLACK_MS && since <= at + AFTERMATH_MS;
  })?.metadata.name;
  const stranded = p => {
    const pod = pods.find(x => x.metadata.namespace === p.namespace && x.metadata.name === p.pod);
    const held = pod && !pod.spec?.nodeName ? heldTo(pod) : null;
    return held?.every(h => lost.includes(h)) ? held[0] : undefined;
  };
  return problems.map(p => {
    if (p.under) return p;
    const waits = (p.kind === 'Volume' && p.summary.endsWith(': degraded')) || (p.kind === 'Application' && p.summary.includes(': Progressing '));
    const node = waits ? after(p) : p.pod && stranded(p);
    return node ? { ...p, under: `node/${node}/Ready` } : p;
  });
}

/** The remedies for the node problems, and what of our own can be taken back. */
export function planNodes({ problems, nodes = [], pods = [], volumes = [], daemonSet, mayClose, longhornNamespace }, now) {
  const lock = lockOf(daemonSet, now);
  const ours = lock?.nodeID === HOLDER;
  // Renewed when half of it is over, and never taken from another holder.
  const holds = Boolean(daemonSet) && (!lock || (ours && !(lock.until - now > HOLD_MS / 2)));
  const planned = problems.map(p => {
    if (p.kind !== 'Node') return p;
    if (p.key.endsWith('/Ready') && holds) return { ...p, remedy: { action: 'hold' } };
    const node = nodes.find(n => n.metadata.name === p.name);
    const elsewhere = nodes.some(n => n !== node && takesPods(n));
    if (p.key.endsWith('/storage') && mayClose && node && !node.spec?.unschedulable && elsewhere) return { ...p, remedy: { action: 'close', node: p.name } };
    return p;
  });
  // Opened when the driver says it is ready, not merely when it is no problem
  // yet. A node a person uncordoned loses our mark at once: left on it, the
  // mark would make the next cordon by hand look like ours.
  const well = n => ready(n) && driverOn(n, pods, longhornNamespace).state?.status === 'True';
  const settle = mayClose ? nodes.filter(n => marked(n) && (!n.spec?.unschedulable || well(n))).map(n => ({ action: 'open', node: n.metadata.name })) : [];
  // The next reboot waits for the replicas too, not only for the node.
  const whole = nodes.every(ready) && !volumes.some(v => v.status?.state === 'faulted' || v.status?.robustness === 'faulted' || (v.status?.state === 'attached' && v.status.robustness !== 'healthy'));
  if (ours && whole) settle.push({ action: 'release' });
  return { problems: planned, settle };
}

/** The four writes. `api` is createKubeApi's function, `kured` the DaemonSet's path, or null without one. */
export function createNodeCare({ api, now, kured, mayClose }) {
  const refuse = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };
  const MERGE = 'application/merge-patch+json';
  // With the version that was read, so a lock kured takes in between, or a
  // node a person cordons, is a conflict and not overwritten.
  const annotate = (object, key, value, spec) => ({
    metadata: { resourceVersion: object.metadata.resourceVersion, annotations: { [key]: value } },
    ...(spec ? { spec } : {}),
  });
  const locked = async () => {
    if (!kured) refuse('CLUSTER_KURED names no DaemonSet', 403);
    const daemonSet = await api('GET', kured);
    return { daemonSet, lock: lockOf(daemonSet, now().getTime()) };
  };
  const nodePath = node => `/api/v1/nodes/${node}`;

  return {
    async hold() {
      const { daemonSet, lock } = await locked();
      if (lock && lock.nodeID !== HOLDER) refuse(`the reboots are held by ${lock.nodeID} already`);
      const value = JSON.stringify({ nodeID: HOLDER, metadata: { unschedulable: false }, created: now().toISOString(), TTL: HOLD_MS * 1e6 });
      await api('PATCH', kured, annotate(daemonSet, LOCK, value), MERGE);
      return { held: new Date(now().getTime() + HOLD_MS).toISOString() };
    },
    async release() {
      const { daemonSet, lock } = await locked();
      if (lock?.nodeID !== HOLDER) refuse('the reboots are not held by the cluster watch');
      await api('PATCH', kured, annotate(daemonSet, LOCK, null), MERGE);
      return { released: true };
    },
    async close({ node }) {
      if (!mayClose) refuse('closing a node is not switched on (CLUSTER_CLOSE_NODES)', 403);
      const nodes = (await api('GET', '/api/v1/nodes')).items ?? [];
      const target = nodes.find(n => n.metadata.name === node) ?? refuse(`there is no node ${node}`, 404);
      if (target.spec?.unschedulable) refuse(`${node} is cordoned already`);
      if (!nodes.some(n => n !== target && takesPods(n))) refuse(`${node} stays open: no other node takes pods`);
      await api('PATCH', nodePath(node), annotate(target, CLOSED, HOLDER, { unschedulable: true }), MERGE);
      return { closed: node };
    },
    async open({ node }) {
      if (!mayClose) refuse('opening a node is not switched on (CLUSTER_CLOSE_NODES)', 403);
      const target = await api('GET', nodePath(node));
      if (!marked(target)) refuse(`${node} was not closed by the cluster watch`);
      await api('PATCH', nodePath(node), annotate(target, CLOSED, null, { unschedulable: null }), MERGE);
      return { opened: node };
    },
  };
}
