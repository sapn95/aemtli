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

/** The name and namespace of the Service an address inside the cluster belongs to, or null. */
function serviceAt(address) {
  const match = /^https?:\/\/([^./:]+)\.([^./:]+)\.svc(?:[.:/]|$)/.exec(address ?? '');
  return match && { name: match[1], namespace: match[2] };
}

/**
 * Marks what a lost node explains: a volume that became a replica short and
 * an app that began to wait when the node was lost (`since`), a pod held to
 * nodes that are all down, an app that waits for such pods alone, whenever it
 * began to, and the address of a Service whose Deployment waits like that. A
 * Deployment without a pod stays a problem of its own: that is an outage
 * someone notices. So does an app that differs from git.
 */
export function underLostNode(problems, { nodes = [], pods = [], deployments = [], apps = [], ownerOf = () => null }) {
  const gone = nodes.filter(n => !ready(n));
  if (!gone.length) return problems;
  const lost = gone.map(n => n.metadata.name);
  // The node whose loss came just before, if there is one.
  const after = p => gone.find(n => {
    const at = Date.parse(n.status?.conditions?.find(c => c.type === 'Ready')?.lastTransitionTime);
    const since = Date.parse(p.since);
    return since >= at - SLACK_MS && since <= at + AFTERMATH_MS;
  })?.metadata.name;
  const strandedPod = pod => {
    const held = pod && !pod.spec?.nodeName ? heldTo(pod) : null;
    return held?.every(h => lost.includes(h)) ? held[0] : undefined;
  };
  const stranded = p => strandedPod(pods.find(x => x.metadata.namespace === p.namespace && x.metadata.name === p.pod));
  // The lost node an app waits for: each of its pods that is not ready was on
  // one or is held to them. One pod that is short for another reason is
  // enough to leave the app a problem. The time does not matter here: an app
  // can begin to wait hours after the loss, when its pod is replaced.
  const waitsFor = p => {
    const app = apps.find(a => a.metadata.namespace === p.namespace && a.metadata.name === p.name);
    const owned = new Set((app?.status?.resources ?? []).map(r => `${r.namespace}/${r.kind}/${r.name}`));
    const own = deployments.filter(d => owned.has(`${d.metadata.namespace}/Deployment/${d.metadata.name}`));
    // Degraded has many reasons. The one a lost node gives is a Deployment
    // that waited for its pod past its deadline.
    const overdue = own.some(d => d.status?.conditions?.some(c => c.type === 'Progressing' && c.status === 'False' && c.reason === 'ProgressDeadlineExceeded'));
    if (!p.summary.includes(': Progressing ') && !(p.summary.includes(': Degraded, ') && overdue)) return undefined;
    // How many pods of each workload a lost node has, and which node.
    const away = new Map();
    let node;
    for (const pod of pods) {
      const owner = ownerOf(pod);
      const id = owner && `${pod.metadata.namespace}/${owner.kind}/${owner.name}`;
      if (!owned.has(id) || ['Succeeded', 'Failed'].includes(pod.status?.phase)) continue;
      // A Deployment has replaced a pod that is being deleted, or cannot: then
      // the new one is missing. A StatefulSet waits until the old one is gone.
      if (owner.kind === 'Deployment' && pod.metadata.deletionTimestamp) continue;
      const at = lost.includes(pod.spec?.nodeName) ? pod.spec.nodeName : ready(pod) ? null : strandedPod(pod);
      if (at === undefined) return undefined;
      if (at) away.set(id, (away.get(id) ?? 0) + 1);
      node ??= at;
    }
    // A pod that was never made is in no list. The Deployment's count has it.
    const unexplained = own.some(d => (d.spec?.replicas ?? 1) - (d.status?.readyReplicas ?? 0) > (away.get(`${d.metadata.namespace}/Deployment/${d.metadata.name}`) ?? 0));
    return unexplained ? undefined : node ?? undefined;
  };
  const explained = problems.map(p => {
    if (p.under || (p.kind === 'Application' && p.summary.endsWith(', OutOfSync'))) return p;
    const waits = (p.kind === 'Volume' && p.summary.endsWith(': degraded')) || (p.kind === 'Application' && p.summary.includes(': Progressing '));
    const node = (waits && after(p)) || (p.kind === 'Application' ? waitsFor(p) : p.pod && stranded(p));
    return node ? { ...p, under: `node/${node}/Ready` } : p;
  });
  // A Service is taken to carry the name of its Deployment; the gateway does
  // not read Services. Where the names differ, the address stays a problem.
  return explained.map(p => {
    const service = p.kind === 'Probe' && !p.under ? serviceAt(p.name) : null;
    const behind = service && explained.find(d => d.kind === 'Deployment' && d.under?.startsWith('node/') && d.namespace === service.namespace && d.name === service.name);
    return behind ? { ...p, under: behind.under } : p;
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
