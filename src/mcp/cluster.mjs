// The cluster, for the watch job and for goose: what is broken, why, and the
// few handgrips that put most of it right again. It talks to the Kubernetes
// API with the gateway pod's own service account; the ClusterRole in the
// overlay grants the reads and exactly the writes below.
//
// What is broken comes from the API alone: Argo CD applications, workloads,
// pods, CronJobs and their Jobs, nodes and the etcd quorum, ExternalSecrets,
// Longhorn volumes and their backups, plus a GET on the public addresses named
// in CLUSTER_PROBES. Each problem has a key that stays
// the same while it lasts, so the watch job can tell a new one from an old
// one, and the handgrip that may help, if there is one:
//
//   restart   a Deployment whose pods crash (rollout restart)
//   rerun     a CronJob whose last run failed (a Job from its template)
//   refresh   an Argo CD application that is out of sync or degraded
//   resync    an ExternalSecret that is not ready (ESO's force-sync)
//
// What only shows over time is judged over time: an app that stays degraded,
// a Deployment that stays without a pod, and pods that are replaced again and
// again, which no single look at the cluster can see (findChurn).
//
// Where the deployment names a log store (CLUSTER_LOGS_URL), its lines can
// be searched too, which is how the log of a pod that is gone is read.
//
// What may be read and touched is narrowed by namespace allow lists the
// deployment sets (CLUSTER_LOG_NAMESPACES, CLUSTER_HEAL_NAMESPACES,
// CLUSTER_RERUN_NAMESPACES); without one, that tool refuses. A log can hold a
// credential, and whoever reads it may be a model that was talked into
// sending it on, so the namespaces of the secret store, the GitOps controller
// and the tunnel are left out there, and what is read is cut and blanked
// before it leaves. The ClusterRole in the overlay is narrowed the same way,
// so the lists hold even if this code is bypassed.
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';
import { runsBetween } from '../web/cron.mjs';

const SA = '/var/run/secrets/kubernetes.io/serviceaccount';
const NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
// A pod that waits this long to be scheduled or started is a problem.
const PENDING_MS = 10 * 60_000;
// Waiting reasons that do not pass by themselves.
const STUCK = new Set(['CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull', 'CreateContainerConfigError', 'InvalidImageName']);
// Longhorn's recurring backup runs nightly; a day and a half without one means
// at least one night was missed.
const BACKUP_MAX_AGE_MS = 36 * 60 * 60_000;
// A node that reboots leaves its volumes degraded until Longhorn has rebuilt
// the replica, which takes minutes. Degraded for longer than this is stuck.
const DEGRADED_GRACE_MS = 30 * 60_000;
// etcd with three members survives one loss. Fewer ready members means the
// next failure stops the cluster.
const ETCD_MEMBERS = 3;
const ETCD_LABEL = 'node-role.kubernetes.io/etcd';
// An Argo CD app is degraded for a moment whenever one of its pods is
// replaced. It is a problem when it stays so; "Progressing" passes by itself,
// and one that does not pass in half an hour is stuck.
const APP_UNHEALTHY_MS = 10 * 60_000;
const APP_PROGRESSING_MS = 30 * 60_000;
// A Deployment with one pod has none while that pod is replaced, which takes
// a gateway a minute or two. Longer than this is an outage.
const UNAVAILABLE_MS = 5 * 60_000;
// Churn is counted over this long.
const CHURN_WINDOW_MS = 60 * 60_000;
// A workload churns when more than twice its pods were replaced in that time
// with its pod template unchanged: three for a workload of one pod. A night
// of node reboots moves a pod twice at most (kured taints the nodes still
// waiting, so a drained pod lands on one that is done), which stays below.
// This many workloads churning at once is one problem of the cluster, not
// one each: a descheduler and a scheduler that disagree move everything.
const CHURN_CLUSTER = 3;
const CHURN_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);
// What a caller may hand back as the memory of its last look: this many
// workloads and pods, and nothing that does not look like what was handed out.
const SEEN_GROUPS = 400;
const SEEN_PODS = 40;
// And this many pods in all, which keeps the memory well below what a
// gateway takes in one call (1 MB) however long the names are.
const SEEN_TOTAL = 2000;
// Why a pod was taken, as its DisruptionTarget condition names it.
const REASON = /^[A-Za-z]{1,60}$/;
const SEEN_KEY = /^([a-z0-9.-]{1,63})\/(Deployment|StatefulSet|DaemonSet)\/([a-z0-9.-]{1,253})@([A-Za-z0-9.-]{0,253})$/;
// A log search goes back this far at most, and returns this much at most.
const SEARCH_RANGE_MS = 24 * 60 * 60_000;
const SEARCH_LINES = 200;
const SEARCH_BYTES = 64 * 1024;
const SEARCH_LINE = 2000;
// What is read of an answer before it is cut to that: a store may send more
// than was asked for.
const SEARCH_READ = 4 * 1024 * 1024;

const bad = message => Object.assign(new Error(message), { status: 400 });

/** A Kubernetes name, checked before it goes into a path. */
function name(value, what) {
  if (typeof value !== 'string' || !NAME.test(value)) throw bad(`${what} is not a Kubernetes name`);
  return value;
}

/**
 * One call to the API with the service account: method, path, body, and the
 * content type a patch needs. Resolves with the parsed body, or the text for
 * a log; rejects with the API's message.
 */
export function createKubeApi({
  baseUrl = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`,
  token,
  ca,
  retries = 3,
  retryDelayMs = 1_000,
  retryBudgetMs = 10_000,
} = {}) {
  const url = new URL(baseUrl);
  const tls = url.protocol === 'https:';
  const caCert = tls ? (ca ?? readFileSync(`${SA}/ca.crt`)) : undefined;
  // An API server that has just restarted answers a list with 429 "storage is
  // (re)initializing" until its cache is warm, a few seconds. A read is asked
  // again after Retry-After, so a restart of one server does not fail a whole
  // watch run. One wait is at most five seconds and all waits of one call at
  // most ten, so a server that stays busy cannot hold the watch for long.
  // Writes are not repeated.
  return async (method, path, body, contentType) => {
    let waited = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await call(method, path, body, contentType);
      } catch (err) {
        if (method !== 'GET' || err.status !== 429 || attempt >= retries) throw err;
        const wait = Math.min(5_000, retryAfterMs(err.retryAfter) ?? retryDelayMs);
        if (waited + wait > retryBudgetMs) throw err;
        waited += wait;
        await new Promise(r => setTimeout(r, wait));
      }
    }
  };

  /** Retry-After in milliseconds, from seconds or an HTTP date; undefined if it says neither. */
  function retryAfterMs(value) {
    if (value === undefined || value === '') return undefined;
    const ms = /^\d+$/.test(value) ? Number(value) * 1_000 : Date.parse(value) - Date.now();
    return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
  }

  function call(method, path, body, contentType = 'application/json') {
    // Read on every call: projected service account tokens are rotated.
    const bearer = token ?? readFileSync(`${SA}/token`, 'utf8').trim();
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const send = tls ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = send({
        hostname: url.hostname, port: url.port, path, method, ca: caCert, timeout: 15_000,
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: 'application/json, text/plain',
          ...(payload ? { 'content-type': contentType, 'content-length': Buffer.byteLength(payload) } : {}),
        },
      }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', c => { data += c; });
        res.on('end', () => {
          let parsed = data;
          try { parsed = data ? JSON.parse(data) : {}; } catch { /* a log is text */ }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
          else reject(Object.assign(new Error(`${method} ${path.split('?')[0]}: ${res.statusCode} ${parsed?.message ?? String(data).slice(0, 200)}`), { status: res.statusCode, retryAfter: res.headers['retry-after'] }));
        });
      });
      req.on('timeout', () => req.destroy(new Error(`${method} ${path.split('?')[0]}: timed out`)));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }
}

/** The condition of `type` on an object, or undefined. */
const condition = (obj, type) => (obj?.status?.conditions ?? []).find(c => c.type === type);

/** Whether a Job has finished, and how. */
function jobOutcome(job) {
  if (condition(job, 'Complete')?.status === 'True') return 'complete';
  if (condition(job, 'Failed')?.status === 'True') return 'failed';
  return 'running';
}

/** The Deployment, StatefulSet, DaemonSet or Job a pod belongs to, as kind/name. */
function ownerOf(pod, replicaSets) {
  const ref = (pod.metadata.ownerReferences ?? []).find(r => r.controller) ?? pod.metadata.ownerReferences?.[0];
  if (!ref) return { kind: 'Pod', name: pod.metadata.name };
  if (ref.kind === 'ReplicaSet') {
    const rs = replicaSets.find(r => r.metadata.namespace === pod.metadata.namespace && r.metadata.name === ref.name);
    const dep = (rs?.metadata.ownerReferences ?? []).find(r => r.kind === 'Deployment');
    if (dep) return { kind: 'Deployment', name: dep.name };
  }
  return { kind: ref.kind, name: ref.name };
}

/** The memory of an earlier look, as far as it is what findChurn hands out. */
function remembered(seen, now) {
  const groups = new Map();
  if (!seen || typeof seen !== 'object' || Array.isArray(seen)) return groups;
  for (const [key, group] of Object.entries(seen).slice(0, SEEN_GROUPS)) {
    const match = SEEN_KEY.exec(key);
    if (!match || !group || typeof group !== 'object') continue;
    const pods = new Map();
    for (const [id, at] of Object.entries(group.pods && typeof group.pods === 'object' ? group.pods : {}).slice(0, SEEN_PODS)) {
      if (typeof id === 'string' && id.length <= 400 && Number.isFinite(at) && at <= now && now - at < CHURN_WINDOW_MS) pods.set(id, at);
    }
    if (!pods.size) continue;
    groups.set(key, {
      namespace: match[1], kind: match[2], name: match[3],
      born: Number.isFinite(group.born) ? group.born : null,
      size: Number.isInteger(group.size) && group.size > 0 && group.size <= 1000 ? group.size : 1,
      pods,
      why: new Set((Array.isArray(group.why) ? group.why : []).filter(r => typeof r === 'string' && REASON.test(r)).slice(0, 4)),
    });
  }
  return groups;
}

/**
 * Churn: the pods of a workload are replaced again and again while its pod
 * template stays the same. That is no rollout (a new template) and no crash
 * (the same pod starts again): something keeps taking the pods away, such as
 * a descheduler and a scheduler that disagree, or a node that comes and goes.
 * Nothing is broken at any one moment, so no other check sees it, and every
 * replacement shows as a Deployment without a pod for a minute.
 *
 * One look at the cluster shows the pods that are there now, not those that
 * came and went since the last look. So the caller hands back what the last
 * answer remembered (`seen`) and gets the new memory with this one; without
 * it only what one look shows is counted. A pod counts by its name and the
 * time it was made, so a StatefulSet's pod, which keeps its name, counts each
 * time. Pods of a pod template that is itself younger than the window are a
 * rollout, as many of them as the workload has pods.
 *
 * Pure: `now` is a time in milliseconds. `moved` says for each workload how
 * many of its pods were replaced, for underChurn.
 */
export function findChurn({ pods = [], replicaSets = [] }, seen, now) {
  const groups = remembered(seen, now);
  const live = new Map();
  for (const pod of pods) {
    const owner = ownerOf(pod, replicaSets);
    if (!CHURN_KINDS.has(owner.kind)) continue;
    const ref = (pod.metadata.ownerReferences ?? []).find(r => r.controller) ?? pod.metadata.ownerReferences?.[0];
    // The pod template a pod was made from: its ReplicaSet, or the revision a
    // StatefulSet or DaemonSet labels its pods with.
    const set = ref.kind === 'ReplicaSet' ? replicaSets.find(r => r.metadata.namespace === pod.metadata.namespace && r.metadata.name === ref.name) : null;
    const revision = set ? set.metadata.name : String(pod.metadata.labels?.['controller-revision-hash'] ?? '');
    const id = `${pod.metadata.namespace}/${owner.kind}/${owner.name}`;
    const key = `${id}@${revision}`;
    const made = Date.parse(pod.metadata.creationTimestamp);
    if (!SEEN_KEY.test(key) || !Number.isFinite(made)) continue;
    if (!pod.metadata.deletionTimestamp && !['Succeeded', 'Failed'].includes(pod.status?.phase)) live.set(id, (live.get(id) ?? 0) + 1);
    const group = groups.get(key) ?? { namespace: pod.metadata.namespace, kind: owner.kind, name: owner.name, born: null, size: 1, pods: new Map(), why: new Set() };
    groups.set(key, group);
    // When the template is from: its ReplicaSet says so. The other kinds do
    // not, and the oldest pod ever seen of it has to do, which takes their
    // first replacement for a rollout.
    const from = set ? Date.parse(set.metadata.creationTimestamp) : made;
    if (Number.isFinite(from) && (group.born === null || from < group.born)) group.born = from;
    if (made <= now && now - made < CHURN_WINDOW_MS && group.pods.size < SEEN_PODS) group.pods.set(`${pod.metadata.name}@${made}`, made);
    // A pod the cluster itself took says so, and why.
    const taken = condition(pod, 'DisruptionTarget');
    if (taken?.status === 'True' && REASON.test(taken.reason ?? '') && group.why.size < 4) group.why.add(taken.reason);
  }

  const workloads = new Map();
  const memory = {};
  let room = SEEN_TOTAL;
  for (const [key, group] of groups) {
    if (!group.pods.size) continue;
    const id = `${group.namespace}/${group.kind}/${group.name}`;
    // As many pods as it has now, or had when it was last seen with any.
    const size = live.get(id) ?? group.size;
    // Counted in this look whatever happens; remembered while there is room.
    if (group.pods.size <= room) {
      room -= group.pods.size;
      memory[key] = { born: group.born, size, pods: Object.fromEntries(group.pods), ...(group.why.size ? { why: [...group.why] } : {}) };
    }
    const rollout = group.born === null || now - group.born < CHURN_WINDOW_MS ? size : 0;
    const sum = workloads.get(id) ?? { namespace: group.namespace, kind: group.kind, name: group.name, size, replaced: 0, why: new Set() };
    sum.replaced += Math.max(0, group.pods.size - rollout);
    for (const reason of group.why) sum.why.add(reason);
    workloads.set(id, sum);
  }

  const churning = [...workloads].sort(([a], [b]) => a.localeCompare(b))
    .filter(([, w]) => w.replaced > 2 * w.size)
    .map(([id, w]) => ({
      key: `churn/${id}`, kind: w.kind, namespace: w.namespace, name: w.name,
      summary: `${w.kind} ${w.namespace}/${w.name}: its pods keep being replaced (${w.replaced} in the last hour)`,
      replaced: w.replaced, ...(w.why.size ? { reasons: [...w.why] } : {}),
    }));
  const moved = new Map([...workloads].map(([id, w]) => [id, w.replaced]));
  if (churning.length < CHURN_CLUSTER) return { problems: churning, seen: memory, moved };
  // Many at once is one thing to say, and each of them a detail of it.
  const all = churning.reduce((n, p) => n + p.replaced, 0);
  return {
    problems: [
      { key: 'churn/cluster', kind: 'Cluster', name: 'cluster', summary: `Cluster: the pods of ${churning.length} workloads keep being replaced (${all} in the last hour)`, replaced: all, workloads: churning.length },
      ...churning.map(p => ({ ...p, under: 'churn/cluster' })),
    ],
    seen: memory,
    moved,
  };
}

/**
 * Marks what churn explains: a Deployment that is without a pod while its
 * pods keep being replaced, or, while the whole cluster churns, after one of
 * its pods was. `under` names the churn problem, so the watch can say one
 * thing once instead of the same thing every ten minutes. A pod that crashes,
 * cannot pull its image or finds no node is not explained by being moved, and
 * is left as it is.
 */
export function underChurn(problems, churn) {
  const open = new Set(churn.problems.map(p => p.key));
  if (!open.size) return problems;
  return problems.map(p => {
    if (!p.key.startsWith('deployment/')) return p;
    const id = `${p.namespace}/Deployment/${p.name}`;
    const under = open.has(`churn/${id}`) ? `churn/${id}` : open.has('churn/cluster') && churn.moved.get(id) > 0 ? 'churn/cluster' : null;
    return under ? { ...p, under } : p;
  });
}

/**
 * The problems in a snapshot of the cluster. Pure, so it is tested on its
 * own: `now` is a Date, the rest are the API's lists.
 */
export function findProblems({ apps = [], deployments = [], replicaSets = [], pods = [], cronJobs = [], jobs = [], nodes = [], externalSecrets = [], volumes = [], backups = [], probes = [] }, now) {
  const problems = [];
  const add = p => problems.push(p);

  for (const app of apps) {
    const health = app.status?.health?.status ?? 'Unknown';
    const sync = app.status?.sync?.status ?? 'Unknown';
    // Since when the health is what it is. An app that does not say (an older
    // Argo CD) is judged at once, as it always was.
    const since = Date.parse(app.status?.health?.lastTransitionTime ?? '');
    const lasted = ms => !Number.isFinite(since) || now - since > ms;
    const unhealthy = ['Degraded', 'Missing', 'Unknown'].includes(health) && lasted(APP_UNHEALTHY_MS);
    // Progressing passes by itself, and a sync in flight is not a problem
    // yet. One that has not passed in half an hour will not.
    const stuck = health === 'Progressing' && Number.isFinite(since) && now - since > APP_PROGRESSING_MS;
    if (unhealthy || stuck || sync === 'OutOfSync') {
      add({
        key: `argo/${app.metadata.name}`, kind: 'Application', namespace: app.metadata.namespace, name: app.metadata.name,
        summary: `Argo CD app ${app.metadata.name}: ${stuck ? `Progressing for over ${APP_PROGRESSING_MS / 60_000} minutes` : health}, ${sync}`,
        ...(Number.isFinite(since) ? { since: new Date(since).toISOString() } : {}),
        remedy: { action: 'refresh', namespace: app.metadata.namespace, app: app.metadata.name },
      });
    }
  }

  // Pods that crash or cannot start, grouped by what owns them, so ten pods
  // of one Deployment are one problem.
  const byOwner = new Map();
  for (const pod of pods) {
    if (['Succeeded', 'Failed'].includes(pod.status?.phase)) continue;
    const owner = ownerOf(pod, replicaSets);
    // A Job's pods are judged by their CronJob below.
    if (owner.kind === 'Job') continue;
    const waiting = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]
      .map(c => c.state?.waiting?.reason).find(r => STUCK.has(r));
    const pendingFor = now - Date.parse(pod.metadata.creationTimestamp);
    const reason = waiting ?? (pod.status?.phase === 'Pending' && pendingFor > PENDING_MS ? 'Pending' : null);
    if (!reason) continue;
    const key = `pod/${pod.metadata.namespace}/${owner.kind}/${owner.name}`;
    if (byOwner.has(key)) continue;
    byOwner.set(key, true);
    add({
      key, kind: owner.kind, namespace: pod.metadata.namespace, name: owner.name, pod: pod.metadata.name,
      summary: `${owner.kind} ${pod.metadata.namespace}/${owner.name}: ${reason}`,
      // Restarting helps a crash that a fresh start clears; an image that
      // cannot be pulled or a pod with no room waits for a fix in git.
      ...(owner.kind === 'Deployment' && reason === 'CrashLoopBackOff' ? { remedy: { action: 'restart', namespace: pod.metadata.namespace, deployment: owner.name } } : {}),
    });
  }

  for (const dep of deployments) {
    const want = dep.spec?.replicas ?? 1;
    if (want === 0) continue;
    const available = condition(dep, 'Available');
    const key = `deployment/${dep.metadata.namespace}/${dep.metadata.name}`;
    // Without a pod for the moment one is replaced is not an outage.
    const unavailableFor = now - Date.parse(available?.lastTransitionTime ?? '');
    const passing = Number.isFinite(unavailableFor) && unavailableFor <= UNAVAILABLE_MS;
    if (available?.status === 'False' && !passing && ![...byOwner.keys()].some(k => k === `pod/${dep.metadata.namespace}/Deployment/${dep.metadata.name}`)) {
      add({ key, kind: 'Deployment', namespace: dep.metadata.namespace, name: dep.metadata.name, summary: `Deployment ${dep.metadata.namespace}/${dep.metadata.name}: ${dep.status?.readyReplicas ?? 0} of ${want} ready` });
    }
  }

  for (const cron of cronJobs) {
    if (cron.spec?.suspend) continue;
    const ns = cron.metadata.namespace;
    const mine = jobs
      .filter(j => j.metadata.namespace === ns && (j.metadata.ownerReferences ?? []).some(r => r.kind === 'CronJob' && r.name === cron.metadata.name))
      .sort((a, b) => Date.parse(b.metadata.creationTimestamp) - Date.parse(a.metadata.creationTimestamp));
    const finished = mine.filter(j => jobOutcome(j) !== 'running');
    const last = finished[0];
    const key = `cronjob/${ns}/${cron.metadata.name}`;
    const remedy = { action: 'rerun', namespace: ns, cronjob: cron.metadata.name };
    // How long it has been without a good run, for whoever has to say so
    // more than once: the last success, and the slots that went by since.
    // A CronJob that never succeeded is judged from its birth.
    const since = Date.parse(cron.status?.lastSuccessfulTime ?? cron.metadata.creationTimestamp);
    let missed = [];
    try {
      missed = runsBetween(cron.spec.schedule, new Date(since), new Date(now - 60 * 60_000), cron.spec.timeZone || 'UTC', 100);
    } catch {
      // A schedule the parser does not know: not judged.
    }
    const without = {
      ...(cron.status?.lastSuccessfulTime ? { lastSuccess: cron.status.lastSuccessfulTime } : {}),
      missedRuns: missed.length,
    };
    if (last && jobOutcome(last) === 'failed') {
      const failedInARow = finished.findIndex(j => jobOutcome(j) !== 'failed');
      const count = failedInARow === -1 ? finished.length : failedInARow;
      const failed = condition(last, 'Failed');
      add({
        key, kind: 'CronJob', namespace: ns, name: cron.metadata.name, job: last.metadata.name,
        summary: `CronJob ${ns}/${cron.metadata.name}: the last ${count === 1 ? 'run' : `${count} runs`} failed${failed?.message ? ` (${failed.message})` : ''}`,
        // Why Kubernetes gave up on the Job: PodFailurePolicy when the pod
        // ended with a code its policy names (the chore failed and said so),
        // BackoffLimitExceeded or DeadlineExceeded when pods were lost or
        // ran out of time.
        failedRuns: count, ...(failed?.reason ? { reason: failed.reason } : {}),
        startedAt: last.status?.startTime ?? last.metadata.creationTimestamp,
        ...without, remedy,
      });
      continue;
    }
    // Missed: two or more slots went by since the last success, and nothing
    // is running now.
    if (missed.length >= 2 && !mine.some(j => jobOutcome(j) === 'running')) {
      add({ key, kind: 'CronJob', namespace: ns, name: cron.metadata.name, summary: `CronJob ${ns}/${cron.metadata.name}: no successful run since ${new Date(since).toISOString().slice(0, 16)}Z`, ...without, remedy });
    }
  }

  for (const node of nodes) {
    const ready = condition(node, 'Ready');
    if (ready?.status !== 'True') add({ key: `node/${node.metadata.name}/Ready`, kind: 'Node', name: node.metadata.name, summary: `Node ${node.metadata.name} is not ready` });
    for (const type of ['DiskPressure', 'MemoryPressure', 'PIDPressure']) {
      if (condition(node, type)?.status === 'True') add({ key: `node/${node.metadata.name}/${type}`, kind: 'Node', name: node.metadata.name, summary: `Node ${node.metadata.name}: ${type}` });
    }
  }

  // A cluster on SQLite has no etcd role on any node and is not judged; one
  // that has the role on any node is held to three ready members.
  const etcd = nodes.filter(n => n.metadata.labels?.[ETCD_LABEL] === 'true');
  const etcdReady = etcd.filter(n => condition(n, 'Ready')?.status === 'True');
  if (etcd.length && etcdReady.length < ETCD_MEMBERS) {
    const down = etcd.filter(n => !etcdReady.includes(n)).map(n => n.metadata.name);
    add({
      key: 'etcd/quorum', kind: 'Node', name: 'etcd',
      summary: `etcd: ${etcdReady.length} of ${ETCD_MEMBERS} members ready${down.length ? ` (not ready: ${down.join(', ')})` : ''}`,
    });
  }

  // Longhorn volumes. A detached volume reports no robustness and writes
  // nothing that a backup would miss, so only attached ones are judged on
  // both counts; a faulted one always is.
  const newestBackup = new Map();
  for (const b of backups) {
    if (b.status?.state !== 'Completed') continue;
    const volume = b.status?.volumeName ?? b.metadata.labels?.['backup-volume'];
    const at = Date.parse(b.status?.backupCreatedAt ?? b.status?.snapshotCreatedAt ?? '');
    if (volume && Number.isFinite(at) && at > (newestBackup.get(volume) ?? -Infinity)) newestBackup.set(volume, at);
  }
  for (const vol of volumes) {
    const id = vol.metadata.name;
    const pvc = vol.status?.kubernetesStatus;
    const label = pvc?.pvcName ? `${pvc.namespace}/${pvc.pvcName}` : id;
    const state = vol.status?.state;
    const robustness = vol.status?.robustness;
    const degradedSince = Date.parse(vol.status?.lastDegradedAt ?? '');
    const rebuilding = robustness === 'degraded' && now - degradedSince <= DEGRADED_GRACE_MS;
    if (state === 'faulted' || (state === 'attached' && robustness !== 'healthy' && !rebuilding)) {
      add({ key: `longhorn/volume/${id}`, kind: 'Volume', namespace: vol.metadata.namespace, name: id, summary: `Longhorn volume ${label}: ${state === 'faulted' ? 'faulted' : robustness ?? 'unknown'}` });
    }
    if (state !== 'attached') continue;
    const last = newestBackup.get(id);
    // A volume younger than the limit may not have had its first night yet.
    const since = last ?? Date.parse(vol.metadata.creationTimestamp);
    if (now - since > BACKUP_MAX_AGE_MS) {
      add({
        key: `longhorn/backup/${id}`, kind: 'Volume', namespace: vol.metadata.namespace, name: id,
        summary: `Longhorn volume ${label}: ${last ? `newest backup from ${new Date(last).toISOString().slice(0, 16)}Z` : 'no completed backup'}`,
      });
    }
  }

  for (const es of externalSecrets) {
    const ready = condition(es, 'Ready');
    if (ready && ready.status !== 'True') {
      add({
        key: `externalsecret/${es.metadata.namespace}/${es.metadata.name}`, kind: 'ExternalSecret', namespace: es.metadata.namespace, name: es.metadata.name,
        summary: `ExternalSecret ${es.metadata.namespace}/${es.metadata.name}: ${ready.message ?? ready.reason ?? 'not ready'}`,
        remedy: { action: 'resync', namespace: es.metadata.namespace, externalsecret: es.metadata.name },
      });
    }
  }

  for (const probe of probes) {
    // An optional address may be away on purpose (a machine booted into
    // another system): no answer is no problem, a 5xx still is.
    if (!probe.ok && !(probe.optional && probe.error)) add({ key: `probe/${probe.url}`, kind: 'Probe', name: probe.url, summary: `${probe.url}: ${probe.error ?? `answered ${probe.status}`}` });
  }
  return problems;
}

// What a credential looks like in a log line. Not a guarantee, a backstop:
// the namespace allow list is what keeps the secret stores' logs out.
const BLANK = [
  // Private keys, whole blocks.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[a private key, blanked]'],
  // Authorization and cookie headers, as text or as JSON.
  [/(["']?(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token|digest)?\s*)[^\s"',;]+/gi, '$1[blanked]'],
  [/(["']?(?:set-)?cookie["']?\s*[:=]\s*["']?)[^"'\n]+/gi, '$1[blanked]'],
  // Credentials in a URL.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1[blanked]@'],
  // key=value and "key": "value" for names that hold secrets.
  [/((?:^|[\s"',;{(&?])["']?[\w.-]*(?:token|password|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|credential|signature|code)["']?\s*[:=]\s*["']?)[^\s"',;&)}]+/gi, '$1[blanked]'],
  // --token x, --password=x.
  [/(--[\w-]*(?:token|password|secret|key)[\w-]*[=\s]+)\S+/gi, '$1[blanked]'],
  // Tokens that say what they are by their prefix.
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[\w-]{20,}|sk-[A-Za-z0-9]{20,}|xox[abprs]-[\w-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|cfat_[\w-]{20,}|tk_[A-Za-z0-9]{20,})\b/g, '[a token, blanked]'],
  [/\b(eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})\b/g, '[a JWT, blanked]'],
];

/** A log with what looks like a credential blanked, at most `max` characters from the end. */
export function redact(text, max = 12_000) {
  let out = String(text);
  for (const [pattern, replacement] of BLANK) out = out.replace(pattern, replacement);
  return out.slice(-max);
}

/** A namespace allow list from its setting: comma-separated names. */
export function namespaces(setting) {
  return new Set(String(setting ?? '').split(',').map(s => s.trim()).filter(Boolean));
}

/**
 * The cluster client: `api` is createKubeApi's function, `fetchImpl` and
 * `probes` the public addresses to look at, `now` the clock.
 */
/** The query address of a log store from its base address; http or https, and no credentials in it. */
function searchAddress(base) {
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new Error('CLUSTER_LOGS_URL is not an address');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('CLUSTER_LOGS_URL is an http or https address without credentials');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}/select/logsql/query`;
}

/**
 * One row of a search as it is handed out: a log line with its time, pod and
 * container, or, for a query that counts or groups, the row itself. Blanked
 * whole before it is cut, so a cut cannot leave half a token that no pattern
 * knows any more.
 */
function lineOf(entry) {
  const text = value => redact(String(value), Infinity).slice(0, SEARCH_LINE);
  if (entry._msg === undefined) return { time: String(entry._time ?? ''), row: text(JSON.stringify(entry)) };
  return {
    time: String(entry._time ?? ''),
    ...(entry.pod ? { pod: String(entry.pod).slice(0, 253) } : {}),
    ...(entry.container ? { container: String(entry.container).slice(0, 253) } : {}),
    line: text(entry._msg),
  };
}

/**
 * A time of the store as text that sorts: it writes as many digits of the
 * second as it has, down to nanoseconds, and a Date keeps three of them.
 */
function stamp(time) {
  const [whole, fraction = ''] = time.replace(/Z$/, '').split('.');
  return `${whole}.${fraction.padEnd(9, '0')}`;
}

/** A response's text, read up to `max` bytes and no further. */
async function bodyUpTo(res, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    const room = max - size;
    if (room <= 0) break;
    chunks.push(Buffer.from(chunk).subarray(0, room));
    size += Math.min(chunk.length, room);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createCluster({
  api,
  probes = [],
  fetchImpl = fetch,
  now = () => new Date(),
  logNamespaces = new Set(),
  healNamespaces = new Set(),
  rerunNamespaces = new Set(),
  longhornNamespace = 'longhorn-system',
  // A log store that speaks VictoriaLogs' query API, and the field its lines
  // carry their namespace in. Without the address there is no search.
  logsUrl,
  logsNamespaceField = 'namespace',
}) {
  const logs = logsUrl ? searchAddress(logsUrl) : null;
  if (logs && !/^[\w.-]{1,100}$/.test(logsNamespaceField)) throw new Error('CLUSTER_LOGS_NAMESPACE_FIELD is not a field name');
  /** The namespace, if `allowed` names it; an error that says which list it is missing from otherwise. */
  const within = (allowed, namespace, what) => {
    name(namespace, 'namespace');
    if (!allowed.has(namespace)) throw Object.assign(new Error(`${what} is not allowed in namespace ${namespace} (allowed: ${[...allowed].join(', ') || 'none'})`), { status: 403 });
    return namespace;
  };
  const list = async path => (await api('GET', path)).items ?? [];
  // A kind that is not installed (no Argo CD, no ESO) is no error: it has none.
  const optional = path => list(path).catch(err => (/: 404 /.test(err.message) ? [] : Promise.reject(err)));

  // A leading ? marks an address that may not answer at all.
  async function probe(entry) {
    const silent = entry.startsWith('?');
    const url = silent ? entry.slice(1) : entry;
    try {
      const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      // A redirect to a sign-in is the tunnel answering; 5xx is it, or the app, not.
      return { url, optional: silent, status: res.status, ok: res.status < 500 };
    } catch (err) {
      return { url, optional: silent, ok: false, error: err.cause?.code ?? err.message };
    }
  }

  async function rerun(namespace, cronjob) {
    const cron = await api('GET', `/apis/batch/v1/namespaces/${namespace}/cronjobs/${cronjob}`);
    // Someone switched it off; running it anyway is not a repair.
    if (cron.spec?.suspend) throw Object.assign(new Error(`${namespace}/${cronjob} is suspended`), { status: 409 });
    const spec = structuredClone(cron.spec.jobTemplate.spec);
    const job = {
      apiVersion: 'batch/v1', kind: 'Job',
      metadata: {
        generateName: `${cronjob}-heal-`.slice(0, 57),
        labels: { ...(cron.spec.jobTemplate.metadata?.labels ?? {}), 'aemtli.sapn.ch/trigger': 'manual' },
        annotations: { 'cronjob.kubernetes.io/instantiate': 'manual', 'aemtli.sapn.ch/healed-by': 'cluster-watch' },
        ownerReferences: [{ apiVersion: 'batch/v1', kind: 'CronJob', name: cron.metadata.name, uid: cron.metadata.uid, controller: true, blockOwnerDeletion: true }],
      },
      spec,
    };
    const made = await api('POST', `/apis/batch/v1/namespaces/${namespace}/jobs`, job);
    return { started: made.metadata?.name ?? null };
  }

  return {
    /**
     * Everything that is wrong now, each with its key and the handgrip that
     * may help. `seen` is what the last answer handed out under that name:
     * with it, pods that were replaced between two looks are counted.
     */
    async health({ seen } = {}) {
      // Longhorn is read in its own namespace only: that is all the role
      // grants, and where Longhorn keeps its objects.
      const longhorn = `/apis/longhorn.io/v1beta2/namespaces/${name(longhornNamespace, 'namespace')}`;
      const [apps, deployments, replicaSets, pods, cronJobs, jobs, nodes, externalSecrets, volumes, backups, looked] = await Promise.all([
        optional('/apis/argoproj.io/v1alpha1/applications'),
        list('/apis/apps/v1/deployments'),
        list('/apis/apps/v1/replicasets'),
        list('/api/v1/pods'),
        list('/apis/batch/v1/cronjobs'),
        list('/apis/batch/v1/jobs'),
        list('/api/v1/nodes'),
        optional('/apis/external-secrets.io/v1/externalsecrets'),
        optional(`${longhorn}/volumes`),
        optional(`${longhorn}/backups`),
        Promise.all(probes.map(probe)),
      ]);
      const at = now().getTime();
      const churn = findChurn({ pods, replicaSets }, seen, at);
      const problems = [
        ...underChurn(findProblems({ apps, deployments, replicaSets, pods, cronJobs, jobs, nodes, externalSecrets, volumes, backups, probes: looked }, at), churn),
        ...churn.problems,
      ];
      return {
        problems,
        looked: { apps: apps.length, deployments: deployments.length, pods: pods.length, cronJobs: cronJobs.length, nodes: nodes.length, externalSecrets: externalSecrets.length, volumes: volumes.length, backups: backups.length, probes: looked.length },
        seen: churn.seen,
      };
    },

    /**
     * Lines from the log store, for what a pod's own log no longer has: the
     * pod is gone, or it wrote more since. `query` is LogsQL. The namespace
     * is not part of it: it goes to the store as an extra filter, which the
     * store applies to the query and to every query inside it, so no query
     * reads a namespace the list does not name.
     */
    ...(logs ? {
      async search({ namespace, query = '*', start, end, limit = 100 }) {
        within(logNamespaces, namespace, 'searching logs');
        if (typeof query !== 'string' || !query.trim() || query.length > 1000) throw bad('query is LogsQL, up to 1000 characters');
        if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_LINES) throw bad(`limit is a whole number from 1 to ${SEARCH_LINES}`);
        const time = (value, otherwise, what) => {
          if (value === undefined) return otherwise;
          const t = typeof value === 'string' ? Date.parse(value) : NaN;
          if (!Number.isFinite(t)) throw bad(`${what} is a time such as 2026-01-05T06:00:00Z`);
          return t;
        };
        const to = time(end, now().getTime(), 'end');
        const from = time(start, to - 60 * 60_000, 'start');
        if (from >= to) throw bad('start is before end');
        if (to - from > SEARCH_RANGE_MS) throw bad('a search covers 24 hours at most');
        const res = await fetchImpl(logs, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            query,
            start: new Date(from).toISOString(),
            end: new Date(to).toISOString(),
            limit: String(limit),
            // The store gives up before this call does.
            timeout: '20s',
            extra_filters: JSON.stringify({ [logsNamespaceField]: namespace }),
          }).toString(),
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          // What the store says about a query it cannot read helps to write
          // a better one; it is blanked and cut like a log line.
          const said = redact((await bodyUpTo(res, 4096)).replace(/\s+/g, ' ').trim(), Infinity).slice(0, 300);
          throw Object.assign(new Error(`the log store answered ${res.status}${said ? `: ${said}` : ''}`), { status: res.status === 400 ? 400 : 502 });
        }
        const found = [];
        for (const line of (await bodyUpTo(res, SEARCH_READ)).split('\n')) {
          let entry;
          try { entry = JSON.parse(line); } catch { continue; }
          if (entry && typeof entry === 'object') found.push(lineOf(entry));
        }
        // Log lines: the newest are kept when there are too many or too much,
        // and handed out oldest first, as a log reads. Rows of a query that
        // counts or groups have no time and keep the order the query gave.
        const lines = found.every(f => f.time);
        if (lines) found.sort((a, b) => (stamp(a.time) < stamp(b.time) ? 1 : stamp(a.time) > stamp(b.time) ? -1 : 0));
        const kept = [];
        let bytes = 0;
        for (const entry of found.slice(0, limit)) {
          bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
          if (bytes > SEARCH_BYTES) break;
          kept.push(entry);
        }
        return {
          namespace, from: new Date(from).toISOString(), to: new Date(to).toISOString(),
          lines: lines ? kept.reverse() : kept,
          ...(kept.length < found.length ? { cut: `the ${lines ? 'newest' : 'first'} ${kept.length} of the ${found.length} the store returned` } : {}),
        };
      },
    } : {}),

    /** The last lines a pod wrote, or a Job's or Deployment's newest pod. */
    async logs({ namespace, pod, job, deployment, container, previous = false, lines = 100 }) {
      within(logNamespaces, namespace, 'reading logs');
      if (!Number.isInteger(lines) || lines < 1 || lines > 500) throw bad('lines is a whole number from 1 to 500');
      let target = pod && name(pod, 'pod');
      if (!target) {
        const selector = job ? `job-name=${name(job, 'job')}` : deployment ? null : undefined;
        if (selector === undefined) throw bad('name a pod, a job or a deployment');
        let pods;
        if (selector) pods = await list(`/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(selector)}`);
        else {
          const dep = await api('GET', `/apis/apps/v1/namespaces/${namespace}/deployments/${name(deployment, 'deployment')}`);
          const labels = Object.entries(dep.spec?.selector?.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`).join(',');
          pods = await list(`/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(labels)}`);
        }
        pods.sort((a, b) => Date.parse(b.metadata.creationTimestamp) - Date.parse(a.metadata.creationTimestamp));
        target = pods[0]?.metadata.name;
        if (!target) throw bad('no pod found for that');
      }
      const params = new URLSearchParams({ tailLines: String(lines), ...(previous ? { previous: 'true' } : {}), ...(container ? { container: name(container, 'container') } : {}) });
      const text = await api('GET', `/api/v1/namespaces/${namespace}/pods/${target}/log?${params}`);
      return { pod: target, log: redact(typeof text === 'string' ? text : JSON.stringify(text)) };
    },

    /** The warnings Kubernetes noted in a namespace, newest first, at most 30. */
    async events({ namespace, name: object }) {
      within(logNamespaces, namespace, 'reading events');
      const field = ['type=Warning', ...(object ? [`involvedObject.name=${name(object, 'name')}`] : [])].join(',');
      const items = await list(`/api/v1/namespaces/${namespace}/events?fieldSelector=${encodeURIComponent(field)}`);
      return {
        events: items
          .sort((a, b) => Date.parse(b.lastTimestamp ?? b.eventTime ?? 0) - Date.parse(a.lastTimestamp ?? a.eventTime ?? 0))
          .slice(0, 30)
          .map(e => ({ at: e.lastTimestamp ?? e.eventTime ?? null, object: `${e.involvedObject?.kind}/${e.involvedObject?.name}`, reason: e.reason, message: redact(e.message ?? '', 500), count: e.count ?? 1 })),
      };
    },

    /** kubectl rollout restart: a new pod template annotation, so the pods are replaced one by one. */
    async restart({ namespace, deployment }) {
      const path = `/apis/apps/v1/namespaces/${within(healNamespaces, namespace, 'a restart')}/deployments/${name(deployment, 'deployment')}`;
      await api('PATCH', path, { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': now().toISOString() } } } } }, 'application/strategic-merge-patch+json');
      return { restarted: `${namespace}/${deployment}` };
    },

    /** A Job from a CronJob's template now, like kubectl create job --from. */
    async rerun({ namespace, cronjob }) {
      // async, so a bad name is a rejection like every other error here.
      const started = await rerun(within(rerunNamespaces, namespace, 'a rerun'), name(cronjob, 'cronjob'));
      return started;
    },

    /** Asks Argo CD to compare an application with git again (a hard refresh). */
    async refresh({ namespace = 'argocd', app }) {
      await api('PATCH', `/apis/argoproj.io/v1alpha1/namespaces/${name(namespace, 'namespace')}/applications/${name(app, 'app')}`, { metadata: { annotations: { 'argocd.argoproj.io/refresh': 'hard' } } }, 'application/merge-patch+json');
      return { refreshed: `${namespace}/${app}` };
    },

    /** Asks ESO to fetch an ExternalSecret again. */
    async resync({ namespace, externalsecret }) {
      await api('PATCH', `/apis/external-secrets.io/v1/namespaces/${within(healNamespaces, namespace, 'a resync')}/externalsecrets/${name(externalsecret, 'externalsecret')}`, { metadata: { annotations: { 'force-sync': String(now().getTime()) } } }, 'application/merge-patch+json');
      return { resynced: `${namespace}/${externalsecret}` };
    },
  };
}

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const NS = { type: 'string', description: 'The namespace.' };

/** The tools, for an MCP server. */
export function clusterTools(cluster) {
  const read = { readOnlyHint: true };
  const heal = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
  return [
    { name: 'cluster_health', description: 'What is wrong in the cluster now: Argo CD apps that stay degraded or progressing, or are out of sync, pods that crash or cannot start, workloads whose pods keep being replaced (churn), CronJobs whose last run failed or that missed their runs, nodes under pressure or fewer than three etcd members ready, ExternalSecrets not ready, Longhorn volumes degraded or faulted or without a backup in 36 hours, addresses in CLUSTER_PROBES that do not answer (one marked optional with a leading ? may stay silent, but not answer with a 5xx). Each problem has a stable key and, where one may help, a remedy (restart, rerun, refresh, resync). The answer carries "seen": hand it back with the next call, and pods replaced between the two are counted.', inputSchema: obj({ seen: { type: 'object', description: 'The "seen" of the last answer.' } }), annotations: read, run: a => cluster.health(a) },
    { name: 'cluster_logs', description: 'The last lines of a pod\'s log, or of the newest pod of a Job or Deployment. previous: the container before its last restart. Tokens and passwords are blanked.', inputSchema: obj({ namespace: NS, pod: { type: 'string' }, job: { type: 'string' }, deployment: { type: 'string' }, container: { type: 'string' }, previous: { type: 'boolean' }, lines: { type: 'integer', minimum: 1, maximum: 500 } }, ['namespace']), annotations: read, run: a => cluster.logs(a) },
    { name: 'cluster_events', description: 'The warnings Kubernetes noted in a namespace, newest first, optionally for one object by name.', inputSchema: obj({ namespace: NS, name: { type: 'string' } }, ['namespace']), annotations: read, run: a => cluster.events(a) },
    // Only where a log store is set up (CLUSTER_LOGS_URL).
    ...(cluster.search ? [{
      name: 'cluster_logs_search',
      description: `Searches the log store for lines of one namespace, also of pods that are gone. query is LogsQL: a word, "a phrase", error or timeout, pod:="web-0" for one pod, error | stats by (pod) count() to count; * or nothing for every line. start and end are times such as 2026-01-05T06:00:00Z: the hour before end when start is left out, now when end is, 24 hours at most. Returns the newest lines oldest first, at most ${SEARCH_LINES} and ${SEARCH_BYTES / 1024} KB, each cut to ${SEARCH_LINE} characters, with tokens and passwords blanked.`,
      inputSchema: obj({ namespace: NS, query: { type: 'string', maxLength: 1000 }, start: { type: 'string' }, end: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: SEARCH_LINES } }, ['namespace']),
      annotations: read,
      run: a => cluster.search(a),
    }] : []),
    { name: 'cluster_restart', description: 'Restarts a Deployment\'s pods one by one (kubectl rollout restart).', inputSchema: obj({ namespace: NS, deployment: { type: 'string' } }, ['namespace', 'deployment']), annotations: heal, run: a => cluster.restart(a) },
    { name: 'cluster_rerun', description: 'Starts a CronJob\'s Job now, from its template.', inputSchema: obj({ namespace: NS, cronjob: { type: 'string' } }, ['namespace', 'cronjob']), annotations: heal, run: a => cluster.rerun(a) },
    { name: 'cluster_refresh', description: 'Asks Argo CD to compare an application with git again.', inputSchema: obj({ namespace: { type: 'string', description: 'Where the Application lives; argocd when left out.' }, app: { type: 'string' } }, ['app']), annotations: heal, run: a => cluster.refresh(a) },
    { name: 'cluster_resync', description: 'Asks the External Secrets Operator to fetch an ExternalSecret again.', inputSchema: obj({ namespace: NS, externalsecret: { type: 'string' } }, ['namespace', 'externalsecret']), annotations: heal, run: a => cluster.resync(a) },
  ];
}
