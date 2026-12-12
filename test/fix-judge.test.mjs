import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeFix, readDocuments, raiseValue, yamlProblem, MAX_VALUES } from '../src/mcp/fix-judge.mjs';

const FILE = 'podinfo/deployment.yaml';
const DEPLOY = `# podinfo, the example workload
apiVersion: apps/v1
kind: Deployment
metadata:
  name: podinfo
  namespace: demo
  annotations:
    example.com/memory: "64"
spec:
  replicas: 1
  minReadySeconds: 5
  template:
    spec:
      terminationGracePeriodSeconds: 30
      activeDeadlineSeconds: 100
      initContainers:
        - name: migrate
          image: example.com/migrate:1
          resources:
            limits:
              memory: 32Mi
              cpu: 250m
            requests:
              memory: 16Mi
              cpu: 50m
          livenessProbe:
            timeoutSeconds: 4
      containers:
        - name: app
          image: example.com/podinfo:6
          args: ["--port", "9898"]
          env:
            - name: WORKERS
              value: "4"
          ports:
            - containerPort: 9898
          resources:
            limits:
              memory: 64Mi   # was enough once
              cpu: "1"
              ephemeral-storage: 1Gi
            requests:
              memory: 48Mi
              cpu: 0.5
          livenessProbe:
            httpGet:
              path: /healthz
              port: 9898
            timeoutSeconds: 1
            periodSeconds: 10
            initialDelaySeconds: 5
            failureThreshold: 3
            successThreshold: 1
          readinessProbe:
            timeoutSeconds: 2
            periodSeconds: 20
            initialDelaySeconds: 6
            failureThreshold: 4
          startupProbe:
            timeoutSeconds: 3
            periodSeconds: 30
            initialDelaySeconds: 7
            failureThreshold: 5
        - name: sidecar
          image: example.com/sidecar:2
          resources:
            limits:
              memory: '100M'
`;
const POD = 'spec.template.spec';
const APP = `${POD}.containers[0]`;

const CRON = `apiVersion: batch/v1
kind: CronJob
metadata:
  name: backup
spec:
  schedule: "15 6 * * *"
  startingDeadlineSeconds: 300
  successfulJobsHistoryLimit: 3
  jobTemplate:
    spec:
      activeDeadlineSeconds: 1800
      backoffLimit: 2
      template:
        spec:
          terminationGracePeriodSeconds: 20
          restartPolicy: Never
          containers:
            - name: backup
              image: example.com/backup:1
              resources:
                limits:
                  memory: 256Mi
`;
const JOB = `apiVersion: batch/v1
kind: Job
metadata:
  name: migrate
spec:
  activeDeadlineSeconds: 600
  ttlSecondsAfterFinished: 100
  parallelism: 1
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: example.com/migrate:1
          resources:
            requests:
              cpu: 100m
`;
const CONFIG = `apiVersion: v1
kind: ConfigMap
metadata:
  name: podinfo
data:
  workers: "4"
  spec: |
    template:
      spec:
        containers:
          - resources:
              limits:
                memory: 64Mi
`;

/** `text` with the one place that reads `from` reading `to`. */
function swap(text, from, to) {
  assert.equal(text.split(from).length, 2, `the fixture holds ${JSON.stringify(from)} exactly once`);
  return text.replace(from, () => to);
}
const judge = (before, after, path = FILE) => judgeFix([{ path, before, after }]);
function harmless(before, after, path) {
  const verdict = judge(before, after, path);
  assert.deepEqual(verdict.reasons, [], 'no reason against it');
  assert.equal(verdict.harmless, true);
  return verdict;
}
function refused(before, after, why, path) {
  const verdict = judge(before, after, path);
  assert.equal(verdict.harmless, false, `not harmless: ${why}`);
  assert.match(verdict.reasons.join('\n'), why);
  return verdict;
}

test('a raised memory limit is harmless, and the answer says where, from what and to what', () => {
  const verdict = harmless(DEPLOY, swap(DEPLOY, 'memory: 64Mi ', 'memory: 128Mi '));
  assert.deepEqual(verdict, {
    harmless: true,
    changes: [{ path: FILE, at: `${APP}.resources.limits.memory`, from: '64Mi', to: '128Mi' }],
    reasons: [],
  });
});

test('every value of the list, in every kind that has it', () => {
  const each = [
    [DEPLOY, 'memory: 64Mi ', 'memory: 100Mi ', `${APP}.resources.limits.memory`],
    [DEPLOY, 'memory: 48Mi', 'memory: 64Mi', `${APP}.resources.requests.memory`],
    [DEPLOY, 'cpu: "1"', 'cpu: "2"', `${APP}.resources.limits.cpu`],
    [DEPLOY, 'cpu: 0.5', 'cpu: 1', `${APP}.resources.requests.cpu`],
    [DEPLOY, 'memory: 32Mi', 'memory: 64Mi', `${POD}.initContainers[0].resources.limits.memory`],
    [DEPLOY, 'memory: 16Mi', 'memory: 32Mi', `${POD}.initContainers[0].resources.requests.memory`],
    [DEPLOY, 'cpu: 250m', 'cpu: 500m', `${POD}.initContainers[0].resources.limits.cpu`],
    [DEPLOY, 'cpu: 50m', 'cpu: 100m', `${POD}.initContainers[0].resources.requests.cpu`],
    [DEPLOY, "memory: '100M'", "memory: '200M'", `${POD}.containers[1].resources.limits.memory`],
    [DEPLOY, 'timeoutSeconds: 1', 'timeoutSeconds: 2', `${APP}.livenessProbe.timeoutSeconds`],
    [DEPLOY, 'periodSeconds: 10', 'periodSeconds: 20', `${APP}.livenessProbe.periodSeconds`],
    [DEPLOY, 'initialDelaySeconds: 5', 'initialDelaySeconds: 10', `${APP}.livenessProbe.initialDelaySeconds`],
    [DEPLOY, 'failureThreshold: 3', 'failureThreshold: 6', `${APP}.livenessProbe.failureThreshold`],
    [DEPLOY, 'timeoutSeconds: 2', 'timeoutSeconds: 4', `${APP}.readinessProbe.timeoutSeconds`],
    [DEPLOY, 'periodSeconds: 20', 'periodSeconds: 40', `${APP}.readinessProbe.periodSeconds`],
    [DEPLOY, 'initialDelaySeconds: 6', 'initialDelaySeconds: 12', `${APP}.readinessProbe.initialDelaySeconds`],
    [DEPLOY, 'failureThreshold: 4', 'failureThreshold: 8', `${APP}.readinessProbe.failureThreshold`],
    [DEPLOY, 'timeoutSeconds: 3', 'timeoutSeconds: 6', `${APP}.startupProbe.timeoutSeconds`],
    [DEPLOY, 'periodSeconds: 30', 'periodSeconds: 60', `${APP}.startupProbe.periodSeconds`],
    [DEPLOY, 'initialDelaySeconds: 7', 'initialDelaySeconds: 14', `${APP}.startupProbe.initialDelaySeconds`],
    [DEPLOY, 'failureThreshold: 5', 'failureThreshold: 10', `${APP}.startupProbe.failureThreshold`],
    [DEPLOY, 'terminationGracePeriodSeconds: 30', 'terminationGracePeriodSeconds: 60', `${POD}.terminationGracePeriodSeconds`],
    [CRON, 'startingDeadlineSeconds: 300', 'startingDeadlineSeconds: 600', 'spec.startingDeadlineSeconds'],
    [CRON, 'activeDeadlineSeconds: 1800', 'activeDeadlineSeconds: 3600', 'spec.jobTemplate.spec.activeDeadlineSeconds'],
    [CRON, 'terminationGracePeriodSeconds: 20', 'terminationGracePeriodSeconds: 40', 'spec.jobTemplate.spec.template.spec.terminationGracePeriodSeconds'],
    [CRON, 'memory: 256Mi', 'memory: 512Mi', 'spec.jobTemplate.spec.template.spec.containers[0].resources.limits.memory'],
    [JOB, 'activeDeadlineSeconds: 600', 'activeDeadlineSeconds: 1200', 'spec.activeDeadlineSeconds'],
  ];
  for (const [text, from, to, at] of each) {
    assert.equal(harmless(text, swap(text, from, to)).changes[0].at, at, at);
  }
  // The three kinds that keep their pod in the same place.
  for (const kind of ['StatefulSet', 'DaemonSet']) {
    const text = swap(DEPLOY, 'kind: Deployment', `kind: ${kind}`);
    harmless(text, swap(text, 'memory: 64Mi ', 'memory: 128Mi '));
  }
});

test('the pod of a plain Job is on no list, because Kubernetes lets nobody change it; the Job\'s deadline is', () => {
  const JOB_FILE = 'podinfo/job.yaml';
  const FIXED = "a Job's pod cannot be changed once the Job exists, and Kubernetes refuses a manifest that tries";
  // Every value that is on the list for a Deployment, in a Job, in the order
  // the list gives them: the pod, its containers, its init containers.
  const job = `apiVersion: batch/v1
kind: Job
metadata:
  name: migrate
spec:
  activeDeadlineSeconds: 600
  template:
    spec:
      restartPolicy: Never
      terminationGracePeriodSeconds: 30
      initContainers:
        - name: wait
          image: example.com/wait:1
          resources:
            limits:
              memory: 32Mi
      containers:
        - name: migrate
          image: example.com/migrate:1
          resources:
            limits:
              memory: 64Mi
              cpu: 500m
            requests:
              memory: 48Mi
              cpu: 100m
          livenessProbe:
            timeoutSeconds: 1
            periodSeconds: 10
            initialDelaySeconds: 5
            failureThreshold: 3
`;
  const pod = [
    ['terminationGracePeriodSeconds: 30', 'terminationGracePeriodSeconds: 60', `${POD}.terminationGracePeriodSeconds`, '60'],
    ['memory: 64Mi', 'memory: 128Mi', `${APP}.resources.limits.memory`, '128Mi'],
    ['cpu: 500m', 'cpu: 1000m', `${APP}.resources.limits.cpu`, '1000m'],
    ['memory: 48Mi', 'memory: 60Mi', `${APP}.resources.requests.memory`, '60Mi'],
    ['cpu: 100m', 'cpu: 200m', `${APP}.resources.requests.cpu`, '200m'],
    ['timeoutSeconds: 1', 'timeoutSeconds: 2', `${APP}.livenessProbe.timeoutSeconds`, '2'],
    ['periodSeconds: 10', 'periodSeconds: 20', `${APP}.livenessProbe.periodSeconds`, '20'],
    ['initialDelaySeconds: 5', 'initialDelaySeconds: 10', `${APP}.livenessProbe.initialDelaySeconds`, '10'],
    ['failureThreshold: 3', 'failureThreshold: 6', `${APP}.livenessProbe.failureThreshold`, '6'],
    ['memory: 32Mi', 'memory: 40Mi', `${POD}.initContainers[0].resources.limits.memory`, '40Mi'],
  ];
  // The same text as a Deployment: there each of these is a raise that needs no person.
  const deployed = swap(swap(job, 'apiVersion: batch/v1', 'apiVersion: apps/v1'), 'kind: Job', 'kind: Deployment');

  // The judge: a change to the Job's pod is never harmless, and the reason says why.
  for (const [from, to, at] of pod) {
    const verdict = judge(job, swap(job, from, to), JOB_FILE);
    assert.equal(verdict.harmless, false, at);
    assert.deepEqual(verdict.reasons, [`${JOB_FILE}: ${at}: ${FIXED}`]);
    assert.equal(verdict.changes[0].at, at);
    harmless(deployed, swap(deployed, from, to));
  }
  // So is one to a value of the pod that was on no list to begin with.
  refused(job, swap(job, 'example.com/migrate:1', 'example.com/migrate:2'), /^podinfo\/job\.yaml: spec\.template\.spec\.containers\[0\]\.image: a Job's pod cannot be changed once the Job exists/, JOB_FILE);
  refused(job, swap(job, 'restartPolicy: Never', 'restartPolicy: OnFailure'), /spec\.template\.spec\.restartPolicy: a Job's pod cannot be changed/, JOB_FILE);
  // The deadline of the Job itself may be updated while the Job runs.
  const longer = swap(job, 'activeDeadlineSeconds: 600', 'activeDeadlineSeconds: 1200');
  assert.deepEqual(harmless(job, longer, JOB_FILE).changes, [{ path: JOB_FILE, at: 'spec.activeDeadlineSeconds', from: '600', to: '1200' }]);
  // A raise of the deadline does not carry one of the pod with it.
  const both = judge(job, swap(longer, 'memory: 64Mi', 'memory: 128Mi'), JOB_FILE);
  assert.deepEqual(both.reasons, [`${JOB_FILE}: ${APP}.resources.limits.memory: ${FIXED}`]);
  assert.deepEqual(both.changes.map(c => c.at), ['spec.activeDeadlineSeconds', `${APP}.resources.limits.memory`]);
  // A key in quotes is the same key, and the same pod.
  const quoted = swap(job, '  template:\n', '  "template":\n');
  refused(quoted, swap(quoted, 'memory: 64Mi', 'memory: 128Mi'), /resources\.limits\.memory: a Job's pod cannot be changed/, JOB_FILE);
  // What only begins like the pod's place is not the pod: it is just not on the list.
  const beside = swap(job, '  template:\n', '  templateSeconds: 5\n  template:\n');
  refused(beside, swap(beside, 'templateSeconds: 5', 'templateSeconds: 9'), /spec\.templateSeconds is not a value ämtli may raise on its own/, JOB_FILE);
  // A CronJob is the pattern for Jobs to come, so its pod may change.
  harmless(CRON, swap(CRON, 'memory: 256Mi', 'memory: 512Mi'));

  // The list: a Job has its deadline and nothing of its pod, where a Deployment has all ten.
  assert.deepEqual(readDocuments(job).documents, [{ index: 0, kind: 'Job', name: 'migrate', namespace: null, knobs: [{ at: 'spec.activeDeadlineSeconds', value: '600', upTo: '1200' }] }]);
  assert.deepEqual(readDocuments(quoted).documents[0].knobs.map(k => k.at), ['spec.activeDeadlineSeconds']);
  assert.deepEqual(readDocuments(deployed).documents[0].knobs.map(k => k.at), pod.map(([, , at]) => at));
  assert.deepEqual(readDocuments(swap(job, '  activeDeadlineSeconds: 600\n', '')).documents[0].knobs, [], 'a Job without a deadline has nothing to raise');

  // The writer: it refuses a value of the Job's pod with the same reason, and writes the deadline.
  for (const [from, to, at, value] of pod) {
    assert.throws(() => raiseValue(job, { kind: 'Job', name: 'migrate', at, to: value }), err => err.status === 400 && err.message === `${at}: ${FIXED}`, at);
    assert.equal(raiseValue(deployed, { kind: 'Deployment', name: 'migrate', at, to: value }).text, swap(deployed, from, to));
  }
  // Whether the value is there or not: nothing under the pod is written.
  for (const at of ['spec.template', 'spec.template.spec.containers[0].image', 'spec.template.spec.containers[7].resources.limits.memory', 'spec.template.metadata.labels.app']) {
    assert.throws(() => raiseValue(job, { kind: 'Job', name: 'migrate', at, to: '2' }), err => err.status === 400 && err.message === `${at}: ${FIXED}`, at);
  }
  for (const at of ['spec.templateSeconds', 'spec.templates.spec', 'spec.parallelism', 'spec.template[0].spec']) {
    assert.throws(() => raiseValue(job, { kind: 'Job', name: 'migrate', at, to: '2' }), err => err.status === 400 && /^Job migrate has no .*, or it is not a value ämtli may raise; nothing is added to a file$/.test(err.message), at);
  }
  const written = raiseValue(job, { kind: 'Job', name: 'migrate', at: 'spec.activeDeadlineSeconds', to: '1200' });
  assert.deepEqual(written, { text: longer, from: '600', to: '1200', field: 'activeDeadlineSeconds' });
});

test('in a pod that sets resources for all its containers together, a container\'s own are not raised', () => {
  const HELD = "the pod sets resources for all its containers together, and a container's own have to fit under those";
  // Kubernetes refuses a container limit above the pod's, and requests that add up to more than the pod's.
  const pod = swap(DEPLOY, '      terminationGracePeriodSeconds: 30\n', '      terminationGracePeriodSeconds: 30\n      resources:\n        limits:\n          memory: 100Mi\n        requests:\n          memory: 70Mi\n');
  assert.equal(yamlProblem(pod), null);
  const each = [
    ['memory: 64Mi ', 'memory: 128Mi ', `${APP}.resources.limits.memory`, '128Mi'],
    ['memory: 48Mi', 'memory: 60Mi', `${APP}.resources.requests.memory`, '60Mi'],
    ['cpu: "1"', 'cpu: "2"', `${APP}.resources.limits.cpu`, '2'],
    ['cpu: 0.5', 'cpu: 1', `${APP}.resources.requests.cpu`, '1'],
    ['memory: 32Mi', 'memory: 64Mi', `${POD}.initContainers[0].resources.limits.memory`, '64Mi'],
    ["memory: '100M'", "memory: '150M'", `${POD}.containers[1].resources.limits.memory`, '150M'],
  ];
  for (const [from, to, at, value] of each) {
    assert.deepEqual(judge(pod, swap(pod, from, to)).reasons, [`${FILE}: ${at}: ${HELD}`]);
    assert.throws(() => raiseValue(pod, { kind: 'Deployment', name: 'podinfo', at, to: value }), err => err.status === 400 && err.message === `${at}: ${HELD}`, at);
    // Without the pod's own resources each of them is a raise like any other.
    harmless(DEPLOY, swap(DEPLOY, from, to));
  }
  // The values are listed, and none of them is offered a raise.
  const knobs = readDocuments(pod).documents[0].knobs;
  assert.equal(knobs.length, readDocuments(DEPLOY).documents[0].knobs.length);
  for (const knob of knobs) assert.equal(knob.upTo === null, knob.at.includes('.resources.'), knob.at);
  assert.equal(knobs.filter(knob => knob.at.includes('.resources.')).length, 9);
  // What is not a container's resources goes up as before.
  harmless(pod, swap(pod, 'timeoutSeconds: 1', 'timeoutSeconds: 2'));
  harmless(pod, swap(pod, 'terminationGracePeriodSeconds: 30', 'terminationGracePeriodSeconds: 60'));
  assert.equal(raiseValue(pod, { kind: 'Deployment', name: 'podinfo', at: `${APP}.livenessProbe.timeoutSeconds`, to: '2' }).text, swap(pod, 'timeoutSeconds: 1', 'timeoutSeconds: 2'));
  // The pod's own resources are on no list.
  refused(pod, swap(pod, 'memory: 100Mi', 'memory: 200Mi'), /spec\.template\.spec\.resources\.limits\.memory is not a value ämtli may raise on its own/);
  // An empty mapping there is taken for the same, and so is one in a CronJob's pod.
  const empty = swap(DEPLOY, '      terminationGracePeriodSeconds: 30\n', '      terminationGracePeriodSeconds: 30\n      resources: {}\n');
  refused(empty, swap(empty, 'memory: 64Mi ', 'memory: 128Mi '), /the pod sets resources for all its containers together/);
  const cron = swap(CRON, '          restartPolicy: Never\n', '          restartPolicy: Never\n          resources:\n            limits:\n              memory: 300Mi\n');
  refused(cron, swap(cron, 'memory: 256Mi', 'memory: 512Mi'), /spec\.jobTemplate\.spec\.template\.spec\.containers\[0\]\.resources\.limits\.memory: the pod sets resources for all its containers together/);
  // A container's resources are not the pod's: "resources" further down holds nothing.
  harmless(CRON, swap(CRON, 'memory: 256Mi', 'memory: 512Mi'));
});

test('a value goes up, to at most twice what it was, and stays under its cap', () => {
  const each = [
    // [fixture, the line, the old value, the new value, why not (or null)]
    [DEPLOY, 'memory: 64Mi ', '128Mi', null],
    [DEPLOY, 'memory: 64Mi ', '129Mi', /129Mi is more than twice 64Mi/],
    [DEPLOY, 'memory: 64Mi ', '63Mi', /63Mi is not above 64Mi, and only a raise needs no person/],
    [DEPLOY, 'memory: 64Mi ', '65536Ki', /65536Ki is not above 64Mi/],
    [DEPLOY, 'memory: 64Mi ', '65537Ki', null],
    [DEPLOY, 'timeoutSeconds: 1', '3', /3 is more than twice 1/],
    [DEPLOY, 'timeoutSeconds: 1', '0', /0 is not above 1/],
  ];
  for (const [text, line, to, why] of each) {
    const [key] = line.split(' ');
    const after = swap(text, line, `${key} ${to}${line.endsWith(' ') ? ' ' : ''}`);
    if (why) refused(text, after, why);
    else harmless(text, after);
  }

  // Each cap: reaching it is fine, one step over it is not. The old value is
  // set so that only the cap can be what refuses.
  const caps = [
    [DEPLOY, 'memory: 64Mi ', 'memory: ', '1100Mi', '2Gi', '2049Mi', /2049Mi is above 2Gi, the most ämtli sets on its own/],
    [DEPLOY, 'memory: 48Mi', 'memory: ', '600Mi', '1Gi', '1025Mi', /1025Mi is above 1Gi/],
    [DEPLOY, 'cpu: "1"', 'cpu: ', '"1500m"', '"2"', '"2001m"', /2001m is above 2,/],
    [DEPLOY, 'cpu: 0.5', 'cpu: ', '0.6', '1', '1.001', /1\.001 is above 1,/],
    [DEPLOY, 'timeoutSeconds: 1', 'timeoutSeconds: ', '400', '600', '601', /601 is above 600/],
    [DEPLOY, 'periodSeconds: 10', 'periodSeconds: ', '400', '600', '601', /601 is above 600/],
    [DEPLOY, 'initialDelaySeconds: 5', 'initialDelaySeconds: ', '400', '600', '601', /601 is above 600/],
    [DEPLOY, 'failureThreshold: 3', 'failureThreshold: ', '40', '60', '61', /61 is above 60,/],
    [DEPLOY, 'terminationGracePeriodSeconds: 30', 'terminationGracePeriodSeconds: ', '400', '600', '601', /601 is above 600/],
    [JOB, 'activeDeadlineSeconds: 600', 'activeDeadlineSeconds: ', '9000', '14400', '14401', /14401 is above 14400/],
    [CRON, 'activeDeadlineSeconds: 1800', 'activeDeadlineSeconds: ', '9000', '14400', '14401', /14401 is above 14400/],
    [CRON, 'startingDeadlineSeconds: 300', 'startingDeadlineSeconds: ', '2000', '3600', '3601', /3601 is above 3600/],
  ];
  for (const [text, line, key, old, cap, over, why] of caps) {
    const tail = line.endsWith(' ') ? ' ' : '';
    // The limit of the app is lifted first where a request is tried, so that
    // the cap is what stops it and not the limit.
    const roomy = line === 'memory: 48Mi' ? swap(text, 'memory: 64Mi ', 'memory: 2Gi ') : line === 'cpu: 0.5' ? swap(text, 'cpu: "1"', 'cpu: "2"') : text;
    const before = swap(roomy, line, `${key}${old}${tail}`);
    harmless(before, swap(before, `${key}${old}${tail}`, `${key}${cap}${tail}`));
    refused(before, swap(before, `${key}${old}${tail}`, `${key}${over}${tail}`), why);
  }

  // From nothing there is no "twice": a zero stays for a person.
  const zero = swap(DEPLOY, 'timeoutSeconds: 1', 'timeoutSeconds: 0');
  refused(zero, swap(zero, 'timeoutSeconds: 0', 'timeoutSeconds: 1'), /1 is more than twice 0/);
});

test('how an amount may be written, and what is not read as one', () => {
  const memory = (old, fresh) => {
    const before = swap(DEPLOY, 'memory: 64Mi ', `memory: ${old} `);
    return [before, swap(before, `memory: ${old} `, `memory: ${fresh} `)];
  };
  const cpu = (old, fresh) => {
    // The request is lowered first, so that a small limit still stands above it.
    const next = '\n              ephemeral-storage';
    const before = swap(swap(DEPLOY, 'cpu: 0.5', 'cpu: 10m'), `cpu: "1"${next}`, `cpu: ${old}${next}`);
    return [before, swap(before, `cpu: ${old}${next}`, `cpu: ${fresh}${next}`)];
  };
  const seconds = (old, fresh) => {
    const before = swap(DEPLOY, 'timeoutSeconds: 1', `timeoutSeconds: ${old}`);
    return [before, swap(before, `timeoutSeconds: ${old}`, `timeoutSeconds: ${fresh}`)];
  };
  for (const [old, fresh] of [
    ['64Mi', '128Mi'], ['1Gi', '2Gi'], ['1G', '2G'], ['500M', '1G'], ['65536Ki', '131072Ki'], ['64000k', '128000k'],
    ['67108864', '134217728'], ['0.5Gi', '1Gi'], ['1.5Gi', '2Gi'], ['1.25Gi', '1.5Gi'], ['"64Mi"', '"128Mi"'], ["'64Mi'", "'128Mi'"],
    ['1Gi', '1025Mi'],
  ]) harmless(...memory(old, fresh));
  for (const [old, fresh] of [['100m', '200m'], ['0.5', '1'], ['"0.5"', '"1"'], ['1', '1.5'], ['1500m', '2'], ['1', '2'], ['0.25', '0.5'], ["'250m'", "'0.5'"]]) harmless(...cpu(old, fresh));
  harmless(...seconds('5', '10'));

  const notRead = /is not an amount of memory as this judge reads one/;
  for (const [old, fresh] of [
    ['64Mi', '128K'], // a capital K is no quantity
    ['64Mi', '128000m'], // thousandths of a byte
    ['64Mi', '1Ti'], ['64Mi', '1e9'], ['64Mi', '0x8000000'], ['64Mi', '+128Mi'], ['64Mi', '0128Mi'], ['64Mi', '1_28Mi'],
    ['64Mi', '128mi'], ['64Mi', '.5Gi'], ['64Mi', '1.Gi'], ['64Mi', '1.2345Gi'], ['64Mi', '128MiB'], ['64Mi', '１２８Mi'],
    ['64Mi', '9999999999999999Mi'], ['64K', '128Ki'], ['1e3', '2000'], ['064Mi', '128Mi'],
  ]) refused(...memory(old, fresh), notRead);
  refused(...memory('"64Mi"', '" 128Mi"'), notRead);
  refused(...memory('"64Mi"', '"128Mi\\n"'), notRead);
  refused(...memory('64Mi', '-128Mi'), notRead);
  refused(...memory('64Mi', '128 Mi'), notRead);
  for (const [old, fresh] of [['100m', '150.5m'], ['100m', '200u'], ['1', '2e0'], ['1', '2c'], ['100m', '1Mi']]) refused(...cpu(old, fresh), /is not an amount of CPU as this judge reads one/);
  for (const [old, fresh] of [['5', '7.5'], ['5', '10s'], ['5', '010'], ['5', '1e1'], ['5', '0xA']]) refused(...seconds(old, fresh), /is not a whole number as this judge reads one/);
  // A number in quotes is text, and Kubernetes takes no text for seconds.
  refused(...seconds('"5"', '"10"'), /it is written in quotes, and Kubernetes wants a number here/);
});

test('not one other byte: a comment, the spacing, a line', () => {
  const raised = swap(DEPLOY, 'memory: 64Mi ', 'memory: 128Mi ');
  const layout = /changes something that is not a value: a comment, the spacing or the layout/;
  refused(DEPLOY, swap(raised, '# podinfo, the example workload', '# podinfo, an example workload'), /line 1 changes something that is not a value/);
  refused(DEPLOY, swap(raised, '# was enough once', '# is enough now'), /line 39 changes something that is not a value/);
  refused(DEPLOY, swap(raised, 'memory: 128Mi   # was', 'memory: 128Mi  # was'), layout);
  refused(DEPLOY, swap(raised, 'memory: 128Mi ', 'memory:  128Mi'), layout);
  refused(DEPLOY, swap(raised, '  replicas: 1', '  replicas: 1 '), layout);
  refused(DEPLOY, swap(raised, '              memory: 128Mi ', '              memory:\t128Mi '), layout);
  refused(DEPLOY, swap(raised, 'cpu: "1"\n', 'cpu: "1" # new\n'), layout);
  refused(DEPLOY, raised.replaceAll('\n', '\r\n'), layout);
  refused(DEPLOY, `\uFEFF${raised}`, layout);
  // A line more or less is told as that.
  refused(DEPLOY, `${raised}\n`, /it has 69 lines before and 70 after: lines are added or removed/);
  refused(DEPLOY, swap(raised, '# podinfo, the example workload\n', ''), /it has 69 lines before and 68 after/);
  refused(DEPLOY, `---\n${raised}`, /lines are added or removed/);
  refused(DEPLOY, swap(raised, '      terminationGracePeriodSeconds: 30\n      activeDeadlineSeconds: 100\n', '      activeDeadlineSeconds: 100\n      terminationGracePeriodSeconds: 30\n'), /the key "terminationGracePeriodSeconds" becomes "activeDeadlineSeconds" at spec\.template\.spec: keys are not moved, renamed or requoted/);
  // A file that already has Windows line ends keeps them, and that is fine.
  const windows = DEPLOY.replaceAll('\n', '\r\n');
  harmless(windows, swap(windows, 'memory: 64Mi ', 'memory: 128Mi '));
  // The comment may have moved a column because the value grew: it did not change.
  assert.ok(raised.includes('memory: 128Mi   # was enough once'));
  harmless(DEPLOY, raised);
});

test('quotes stay as they are', () => {
  const raised = swap(DEPLOY, 'cpu: "1"', 'cpu: "2"');
  harmless(DEPLOY, raised);
  refused(DEPLOY, swap(DEPLOY, 'cpu: "1"', "cpu: '2'"), /the way the value at spec\.template\.spec\.containers\[0\]\.resources\.limits\.cpu is quoted changes/);
  refused(DEPLOY, swap(DEPLOY, 'cpu: "1"', 'cpu: 2'), /is quoted changes/);
  refused(DEPLOY, swap(DEPLOY, 'memory: 64Mi ', 'memory: "128Mi" '), /is quoted changes/);
  refused(DEPLOY, swap(raised, '            limits:\n              memory: 64Mi ', '            "limits":\n              memory: 64Mi '), /the key "limits" becomes "\\"limits\\"" at spec\.template\.spec\.containers\[0\]\.resources: keys are not moved, renamed or requoted/);
});

test('the shape of the document stays: no key, item or document more or less', () => {
  const raised = swap(DEPLOY, 'memory: 64Mi ', 'memory: 128Mi ');
  const also = (from, to) => swap(swap(raised, from, to), '# podinfo, the example workload\n', '');
  // One line more, one comment line less, so that only the shape differs.
  refused(DEPLOY, also('          ports:\n', '          ports:\n            - containerPort: 22\n'), /an item is added at spec\.template\.spec\.containers\[0\]\.ports/);
  refused(DEPLOY, also('  replicas: 1\n', '  replicas: 1\n  paused: true\n'), /a key is added at spec$/m);
  refused(DEPLOY, also('              cpu: "1"\n', '              cpu: "1"\n              hugepages-2Mi: 1Gi\n'), /a key is added at spec\.template\.spec\.containers\[0\]\.resources\.limits/);
  refused(DEPLOY, `${swap(raised, '# podinfo, the example workload\n', '')}--- {}\n`, /it holds 1 document before and 2 after/);
  // A key less, a comment line more.
  refused(DEPLOY, swap(raised, '  minReadySeconds: 5\n', '  # gone\n'), /a key is removed at spec$/m);
  refused(DEPLOY, swap(raised, '        - name: sidecar\n          image: example.com/sidecar:2\n          resources:\n            limits:\n              memory: \'100M\'\n', '#\n#\n#\n#\n#\n'), /an item is removed at spec\.template\.spec\.containers/);
  refused(DEPLOY, swap(DEPLOY, 'replicas: 1', 'replicas: {}'), /the value at spec\.replicas becomes another kind of thing/);
  refused(DEPLOY, swap(DEPLOY, 'memory: 64Mi ', 'memory: [128Mi] '), /becomes another kind of thing/);
  refused(DEPLOY, swap(DEPLOY, 'replicas: 1', 'replicaz: 1'), /the key "replicas" becomes "replicaz" at spec/);
  // Two documents that change places are two documents of another shape.
  refused(`${DEPLOY}---\n${CONFIG}`, `${CONFIG}---\n${DEPLOY}`, /a key is (added|removed) at metadata/);
  // A key of a flow mapping that stands without a value, and gets one or loses it.
  const bare = swap(DEPLOY, 'args: ["--port", "9898"]', 'args: { port, quiet }');
  assert.equal(yamlProblem(bare), null);
  refused(bare, swap(bare, '{ port, quiet }', '{ port: 1, quiet }'), /a value is added or removed at spec\.template\.spec\.containers\[0\]\.args\.port/);
  refused(swap(bare, '{ port, quiet }', '{ port: 1, quiet }'), bare, /a value is added or removed at spec\.template\.spec\.containers\[0\]\.args\.port/);
  // Left as it is, such a key is nothing that changed.
  harmless(bare, swap(bare, 'memory: 64Mi ', 'memory: 128Mi '));
});

test('a value that may stand in two places, or mean something else, waits for a person', () => {
  const each = [
    ['memory: 64Mi ', 'memory: &m 64Mi ', 'memory: &m 128Mi ', /the document uses an anchor, so a value may stand in two places/],
    ['memory: 64Mi ', 'memory: !!str 64Mi ', 'memory: !!str 128Mi ', /the document uses a tag, which changes what a value means/],
  ];
  for (const [line, old, fresh, why] of each) {
    const before = swap(DEPLOY, line, old);
    refused(before, swap(before, old, fresh), why);
  }
  // Somewhere else in the same document is as bad: an alias reaches anywhere.
  const anchored = swap(swap(DEPLOY, '  name: podinfo\n  namespace', '  name: &n podinfo\n  namespace'), '        - name: app', '        - name: *n');
  refused(anchored, swap(anchored, 'memory: 64Mi ', 'memory: 128Mi '), /the document uses an anchor/);
  // An alias without an anchor before it. The parser used here takes such a
  // document; nothing else that reads the file does, so it is not YAML here.
  const dangling = swap(DEPLOY, '        - name: app', '        - name: *n');
  refused(dangling, swap(dangling, 'memory: 64Mi ', 'memory: 128Mi '), /^podinfo\/deployment\.yaml: it does not parse as it stands: Unresolved alias \*n: no anchor of that name is set before it$/);
  refused(DEPLOY, swap(swap(DEPLOY, 'memory: 64Mi ', 'memory: 128Mi '), "memory: '100M'", 'memory: *lost '), /it does not parse: Unresolved alias \*lost/);
  // The anchor has to come first, and in the same document.
  const late = swap(swap(DEPLOY, '        - name: app', '        - name: *n'), '        - name: sidecar', '        - name: &n sidecar');
  refused(late, swap(late, 'memory: 64Mi ', 'memory: 128Mi '), /it does not parse as it stands: Unresolved alias \*n/);
  const apart = `${swap(CONFIG, 'workers: "4"', 'workers: &n "4"')}---\n${dangling}`;
  refused(apart, swap(apart, 'memory: 64Mi ', 'memory: 128Mi '), /it does not parse as it stands: Unresolved alias \*n/);
  assert.deepEqual(readDocuments(dangling), { error: 'Unresolved alias *n: no anchor of that name is set before it', documents: [] });
  assert.throws(() => raiseValue(dangling, { kind: 'Deployment', name: 'podinfo', at: `${APP}.resources.limits.memory`, to: '128Mi' }), err => err.status === 400 && /^the file does not parse: Unresolved alias \*n/.test(err.message));
  const aliasOnly = swap(DEPLOY, 'memory: 48Mi', 'memory: &r 48Mi');
  refused(aliasOnly, swap(aliasOnly, 'memory: 64Mi ', 'memory: 128Mi '), /the document uses an anchor/);
  const merged = swap(DEPLOY, '          resources:\n            limits:\n              memory: 64Mi ', '          resources:\n            <<: {}\n            limits:\n              memory: 64Mi ');
  refused(merged, swap(merged, 'memory: 64Mi ', 'memory: 128Mi '), /the document uses a merge key, which copies a whole mapping/);
  const tagged = swap(DEPLOY, '          args: ["--port", "9898"]', '          args: !!seq ["--port", "9898"]');
  refused(tagged, swap(tagged, 'memory: 64Mi ', 'memory: 128Mi '), /the document uses a tag/);
  const directed = `%YAML 1.1\n---\n${DEPLOY}`;
  refused(directed, swap(directed, 'memory: 64Mi ', 'memory: 128Mi '), /the document sets YAML directives/);
  // An alias that changes where it points, or an anchor that changes its name.
  const twice = swap(swap(DEPLOY, 'memory: 48Mi', 'memory: &a 48Mi'), 'memory: 16Mi', 'memory: &b 16Mi');
  const pointed = swap(twice, "memory: '100M'", 'memory: *a   ');
  refused(pointed, swap(pointed, 'memory: *a   ', 'memory: *b   '), /an alias changes at spec\.template\.spec\.containers\[1\]\.resources\.limits\.memory/);
  refused(twice, swap(twice, 'memory: &a 48Mi', 'memory: &c 48Mi'), /an anchor or a tag changes at/);
  refused(pointed, swap(pointed, 'memory: *a   ', 'memory: 48Mi '), /an alias changes at/);

  // Another document of the same file may use them: an anchor ends with its document.
  const other = `${swap(CONFIG, 'workers: "4"', 'workers: &w "4"\n  more: *w')}---\n${DEPLOY}`;
  harmless(other, swap(other, 'memory: 64Mi ', 'memory: 128Mi '));
});

test('a line that carries two values is not judged', () => {
  const flow = swap(DEPLOY, '            requests:\n              memory: 48Mi\n              cpu: 0.5\n', '            requests: { memory: 48Mi, cpu: 0.5 }\n#\n#\n');
  refused(flow, swap(flow, '{ memory: 48Mi,', '{ memory: 64Mi,'), /it sits in a flow collection \(\{ \.\.\. \} or \[ \.\.\. \]\), where a line carries more than one value/);
  const list = swap(CRON, `          containers:
            - name: backup
              image: example.com/backup:1
              resources:
                limits:
                  memory: 256Mi
`, '          containers: [{ name: backup, image: "example.com/backup:1", resources: { limits: { memory: 256Mi } } }]\n');
  refused(list, swap(list, 'memory: 256Mi', 'memory: 512Mi'), /it sits in a flow collection/);
  // A flow collection elsewhere is no matter.
  harmless(DEPLOY, swap(DEPLOY, 'memory: 64Mi ', 'memory: 128Mi '));
});

test('a value that is not on the list is not raised, whatever it looks like', () => {
  const each = [
    ['replicas: 1', 'replicas: 2', 'spec.replicas'],
    ['minReadySeconds: 5', 'minReadySeconds: 10', 'spec.minReadySeconds'],
    ['      activeDeadlineSeconds: 100', '      activeDeadlineSeconds: 200', `${POD}.activeDeadlineSeconds`],
    ['image: example.com/podinfo:6', 'image: example.com/podinfo:7', `${APP}.image`],
    ['value: "4"', 'value: "8"', `${APP}.env[0].value`],
    ['containerPort: 9898', 'containerPort: 9899', `${APP}.ports[0].containerPort`],
    ['ephemeral-storage: 1Gi', 'ephemeral-storage: 2Gi', `${APP}.resources.limits["ephemeral-storage"]`],
    ['successThreshold: 1', 'successThreshold: 2', `${APP}.livenessProbe.successThreshold`],
    ['              port: 9898', '              port: 9899', `${APP}.livenessProbe.httpGet.port`],
    ['example.com/memory: "64"', 'example.com/memory: "128"', 'metadata.annotations["example.com/memory"]'],
    // An init container's probe is not on the list.
    ['            timeoutSeconds: 4', '            timeoutSeconds: 8', `${POD}.initContainers[0].livenessProbe.timeoutSeconds`],
    ['"--port", "9898"', '"--port", "9899"', `${APP}.args[1]`],
  ];
  for (const [from, to, at] of each) {
    const verdict = refused(DEPLOY, swap(DEPLOY, from, to), /is not a value ämtli may raise on its own/);
    assert.equal(verdict.changes[0].at, at);
    assert.ok(verdict.reasons[0].includes(`${at} is not a value`), verdict.reasons[0]);
  }
  for (const [text, from, to] of [
    [CRON, 'successfulJobsHistoryLimit: 3', 'successfulJobsHistoryLimit: 6'],
    [CRON, 'backoffLimit: 2', 'backoffLimit: 4'],
    [CRON, 'schedule: "15 6 * * *"', 'schedule: "16 6 * * *"'],
    [JOB, 'ttlSecondsAfterFinished: 100', 'ttlSecondsAfterFinished: 200'],
    [JOB, 'parallelism: 1', 'parallelism: 2'],
  ]) refused(text, swap(text, from, to), /is not a value ämtli may raise on its own/);

  // The right names in the wrong place: a map where the list of containers
  // should be, and a key that only prints like one.
  const mapped = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: podinfo
spec:
  template:
    spec:
      containers:
        0:
          name: app
          resources:
            limits:
              memory: 64Mi
`;
  assert.equal(yamlProblem(mapped), null);
  refused(mapped, swap(mapped, 'memory: 64Mi', 'memory: 128Mi'), /spec\.template\.spec\.containers\[\?\]\.resources\.limits\.memory is not a value ämtli may raise on its own/);
  const keyed = swap(mapped, '        0:', '        "0":');
  refused(keyed, swap(keyed, 'memory: 64Mi', 'memory: 128Mi'), /containers\["0"\]\.resources\.limits\.memory is not a value ämtli may raise on its own/);
  const dotted = swap(JOB, 'spec:\n  activeDeadlineSeconds: 600', '"spec.activeDeadlineSeconds": 600\nspec:\n  activeDeadlineSeconds: 600');
  refused(dotted, swap(dotted, '"spec.activeDeadlineSeconds": 600', '"spec.activeDeadlineSeconds": 900'), /\["spec\.activeDeadlineSeconds"\] is not a value ämtli may raise/);
  // A key in quotes is the same key.
  const quoted = swap(JOB, 'spec:\n  activeDeadlineSeconds', '"spec":\n  activeDeadlineSeconds');
  harmless(quoted, swap(quoted, 'activeDeadlineSeconds: 600', 'activeDeadlineSeconds: 1200'));
});

test('only the workloads, each from the group Kubernetes serves it from', () => {
  const raise = text => swap(text, 'memory: 64Mi ', 'memory: 128Mi ');
  for (const kind of ['Pod', 'ReplicaSet', 'ReplicationController', 'HelmRelease', 'Rollout', 'deployment']) {
    const text = swap(DEPLOY, 'kind: Deployment', `kind: ${kind}`);
    refused(text, raise(text), new RegExp(`a ${kind} of this group is not a workload ämtli changes on its own \\(Deployment, StatefulSet, DaemonSet, Job, CronJob\\)`));
  }
  for (const api of ['example.com/v1', 'apps/v1beta2', 'batch/v1', 'v1']) {
    const text = swap(DEPLOY, 'apiVersion: apps/v1', `apiVersion: ${api}`);
    refused(text, raise(text), /a Deployment of this group is not a workload/);
  }
  const noApi = swap(DEPLOY, 'apiVersion: apps/v1\n', '#\n');
  refused(noApi, raise(noApi), /a Deployment of this group is not a workload/);
  const noKind = swap(DEPLOY, 'kind: Deployment\n', '#\n');
  refused(noKind, raise(noKind), /a document without a kind is not a workload/);
  const numbered = swap(DEPLOY, 'kind: Deployment', 'kind: 7');
  refused(numbered, raise(numbered), /a document without a kind is not a workload/);
  // A kind further down is not the document's kind.
  const nested = swap(noKind, '  name: podinfo\n', '  name: podinfo\n  kind: Deployment\n').replace('  minReadySeconds: 5\n', '');
  refused(nested, raise(nested), /a document without a kind/);
  const listed = `- ${DEPLOY.split('\n').join('\n  ')}`.trimEnd().concat('\n');
  assert.equal(yamlProblem(listed), null);
  refused(listed, raise(listed), /a document without a kind is not a workload/);

  // The pod of a CronJob is not where a Job keeps it, and the other way round.
  const cronAsJob = swap(CRON, 'kind: CronJob', 'kind: Job');
  refused(cronAsJob, swap(cronAsJob, 'memory: 256Mi', 'memory: 512Mi'), /is not a value ämtli may raise on its own/);
  refused(cronAsJob, swap(cronAsJob, 'startingDeadlineSeconds: 300', 'startingDeadlineSeconds: 600'), /is not a value ämtli may raise/);
  const jobAsCron = swap(JOB, 'kind: Job', 'kind: CronJob');
  refused(jobAsCron, swap(jobAsCron, 'cpu: 100m', 'cpu: 200m'), /is not a value ämtli may raise/);
  refused(jobAsCron, swap(jobAsCron, 'activeDeadlineSeconds: 600', 'activeDeadlineSeconds: 1200'), /is not a value ämtli may raise/);
  // A Deployment has no deadline of its own.
  const deadline = swap(DEPLOY, '  minReadySeconds: 5', '  activeDeadlineSeconds: 5');
  refused(deadline, swap(deadline, '  activeDeadlineSeconds: 5', '  activeDeadlineSeconds: 10'), /spec\.activeDeadlineSeconds is not a value/);

  // What only looks like a manifest: the same lines as text inside a ConfigMap.
  refused(CONFIG, swap(CONFIG, 'memory: 64Mi', 'memory: 128Mi'), /data\.spec: a ConfigMap of this group is not a workload/);
  const inArgs = swap(DEPLOY, '          args: ["--port", "9898"]\n', '          command:\n            - |\n              memory: 1\n').replace('  minReadySeconds: 5\n', '');
  refused(inArgs, swap(inArgs, '              memory: 1\n', '              memory: 2\n'), /spec\.template\.spec\.containers\[0\]\.command\[0\] is not a value/);
});

test('files that are not judged at all', () => {
  const raised = swap(DEPLOY, 'memory: 64Mi ', 'memory: 128Mi ');
  for (const path of ['podinfo/kustomization.yaml', 'podinfo/kustomization.yml', 'podinfo/Kustomization.yaml']) refused(DEPLOY, raised, /it is a kustomization, which says what is deployed at all/, path);
  for (const path of ['podinfo/values.yaml', 'podinfo/values.yml', 'podinfo/values-prod.yaml', 'podinfo/values.prod.yaml', 'podinfo/app.values.yaml']) refused(DEPLOY, raised, /it is a Helm values file/, path);
  for (const path of ['podinfo/deployment.json', 'podinfo/deployment', 'podinfo/deployment.yaml.txt']) refused(DEPLOY, raised, /it is not a YAML file/, path);
  // "values" in a name is not the same as being the values file.
  harmless(DEPLOY, raised, 'podinfo/valuesdeployment.yaml');
  harmless(DEPLOY, raised, 'podinfo/deployment.yml');

  assert.match(judgeFix([{ path: FILE, before: null, after: raised }]).reasons[0], /the file is new, and a fix that needs no person adds none/);
  assert.match(judgeFix([{ path: FILE, before: DEPLOY, after: null }]).reasons[0], /the file is removed/);
  assert.match(judgeFix([{ path: FILE, before: DEPLOY }]).reasons[0], /the file is removed/);
  refused(DEPLOY, swap(raised, 'spec:\n  replicas', 'spec: [\n  replicas'), /it does not parse: /);
  const broken = swap(DEPLOY, '  replicas: 1', '  replicas: 1\n  replicas: 1');
  refused(broken, swap(broken, 'memory: 64Mi ', 'memory: 128Mi '), /it does not parse as it stands: Map keys must be unique/);
  // What the parser only warns about is not read either.
  const warned = swap(DEPLOY, '  replicas: 1', '  replicas: !example 1');
  refused(warned, swap(warned, 'memory: 64Mi ', 'memory: 128Mi '), /it does not parse as it stands: Unresolved tag/);

  assert.deepEqual(judgeFix([]), { harmless: false, changes: [], reasons: ['nothing changes'] });
  assert.deepEqual(judgeFix(undefined), { harmless: false, changes: [], reasons: ['nothing changes'] });
  assert.deepEqual(judge(DEPLOY, DEPLOY), { harmless: false, changes: [], reasons: ['nothing changes'] });
  assert.equal(judgeFix([null]).harmless, false);
  assert.equal(judge('', '').harmless, false);
  assert.equal(judge('# only a comment\n', '# only a remark \n').harmless, false);
});

test('a file with several documents: the one that changes is the one that counts', () => {
  const both = `${CONFIG}---\n${DEPLOY}---\n${CRON}`;
  const verdict = harmless(both, swap(swap(both, 'memory: 64Mi ', 'memory: 128Mi '), 'memory: 256Mi', 'memory: 512Mi'));
  assert.deepEqual(verdict.changes.map(c => c.at), [`${APP}.resources.limits.memory`, 'spec.jobTemplate.spec.template.spec.containers[0].resources.limits.memory']);
  refused(both, swap(both, 'workers: "4"', 'workers: "8"'), /data\.workers: a ConfigMap of this group is not a workload/);
  refused(both, swap(swap(both, 'memory: 64Mi ', 'memory: 128Mi '), 'workers: "4"', 'workers: "8"'), /a ConfigMap of this group is not a workload/);
  // Two documents changing places are two documents that changed.
  const pair = `${DEPLOY}---\n${swap(DEPLOY, 'name: podinfo', 'name: podinfo-two')}`;
  refused(pair, `${swap(DEPLOY, 'name: podinfo', 'name: podinfo-two')}---\n${DEPLOY}`, /metadata\.name is not a value ämtli may raise/);
});

test(`at most ${MAX_VALUES} values, counted over every file`, () => {
  const four = [['memory: 64Mi ', 'memory: 128Mi '], ['cpu: "1"', 'cpu: "2"'], ['timeoutSeconds: 1', 'timeoutSeconds: 2'], ['failureThreshold: 3', 'failureThreshold: 6']];
  const all = four.reduce((text, [from, to]) => swap(text, from, to), DEPLOY);
  assert.equal(harmless(DEPLOY, all).changes.length, 4);
  refused(DEPLOY, swap(all, 'periodSeconds: 10', 'periodSeconds: 20'), /5 values change, and a fix that needs no person changes at most 4/);

  const cron = swap(CRON, 'memory: 256Mi', 'memory: 512Mi');
  const three = four.slice(0, 3).reduce((text, [from, to]) => swap(text, from, to), DEPLOY);
  const fine = judgeFix([{ path: FILE, before: DEPLOY, after: three }, { path: 'backup/cronjob.yaml', before: CRON, after: cron }]);
  assert.equal(fine.harmless, true);
  assert.deepEqual(fine.changes.map(c => c.path), [FILE, FILE, FILE, 'backup/cronjob.yaml']);
  const over = judgeFix([{ path: FILE, before: DEPLOY, after: all }, { path: 'backup/cronjob.yaml', before: CRON, after: cron }]);
  assert.equal(over.harmless, false);
  assert.match(over.reasons.join('\n'), /5 values change/);
  // One file that is not harmless spoils the fix.
  const spoiled = judgeFix([{ path: FILE, before: DEPLOY, after: three }, { path: 'backup/cronjob.yaml', before: CRON, after: swap(CRON, 'backoffLimit: 2', 'backoffLimit: 3') }]);
  assert.equal(spoiled.harmless, false);
  assert.match(spoiled.reasons[0], /^backup\/cronjob\.yaml: spec\.jobTemplate\.spec\.backoffLimit is not a value/);
});

test('a request does not end up above its limit', () => {
  refused(DEPLOY, swap(DEPLOY, 'memory: 48Mi', 'memory: 96Mi'), /the request for memory would stand above its limit/);
  harmless(DEPLOY, swap(swap(DEPLOY, 'memory: 48Mi', 'memory: 96Mi'), 'memory: 64Mi ', 'memory: 96Mi '));
  harmless(DEPLOY, swap(DEPLOY, 'memory: 48Mi', 'memory: 64Mi'));
  // Up to the limit is fine, a thousandth over it is not.
  harmless(DEPLOY, swap(DEPLOY, 'cpu: 0.5', 'cpu: 1'));
  const tight = swap(DEPLOY, 'cpu: "1"', 'cpu: "0.8"');
  harmless(tight, swap(tight, 'cpu: 0.5', 'cpu: 0.8'));
  refused(tight, swap(tight, 'cpu: 0.5', 'cpu: 0.801'), /the request for cpu would stand above its limit/);
  refused(tight, swap(tight, 'cpu: 0.5', 'cpu: 801m'), /the request for cpu would stand above its limit/);
  // A limit that cannot be read cannot be compared with.
  const odd = swap(DEPLOY, 'memory: 64Mi ', 'memory: 1Ti ');
  refused(odd, swap(odd, 'memory: 48Mi', 'memory: 64Mi'), /the request and the limit for memory cannot be compared/);
  const wide = swap(DEPLOY, 'memory: 64Mi ', 'memory: |\n                64Mi #');
  assert.equal(yamlProblem(wide), null);
  refused(wide, swap(wide, 'memory: 48Mi', 'memory: 64Mi'), /the request and the limit for memory cannot be compared/);
  // A limit without a request has nothing to stand above it. A request
  // without a limit beside it is held: its limit may stand in the base a
  // patch is laid over, or in a LimitRange of the namespace.
  const unbound = swap(DEPLOY, '              cpu: "1"\n', '');
  refused(unbound, swap(unbound, 'cpu: 0.5', 'cpu: 1'), /requests\.cpu: no limit for cpu stands beside the request, so a raised request cannot be held to one here$/);
  harmless(CRON, swap(CRON, 'memory: 256Mi', 'memory: 512Mi'));
  // A strategic merge patch that carries only the request, as kustomize lays
  // it over a base that has the limit.
  const patch = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: podinfo\nspec:\n  template:\n    spec:\n      containers:\n        - name: app\n          resources:\n            requests:\n              memory: 200Mi\n';
  refused(patch, patch.replace('200Mi', '256Mi'), /requests\.memory: no limit for memory stands beside the request/);
  assert.deepEqual(readDocuments(patch).documents[0].knobs.map(k => [k.at, k.upTo]), [['spec.template.spec.containers[0].resources.requests.memory', null]]);
  // Raising a limit under a request that is already too high does not hide it.
  const upside = swap(DEPLOY, 'memory: 48Mi', 'memory: 200Mi');
  refused(upside, swap(upside, 'memory: 64Mi ', 'memory: 128Mi '), /the request for memory would stand above its limit/);
  // The other container's values are not this container's.
  const crossed = swap(DEPLOY, "memory: '100M'", "memory: '10M'");
  harmless(crossed, swap(crossed, 'memory: 48Mi', 'memory: 64Mi'));
  // And the sidecar's limit is not held against the request of the container before it.
  harmless(crossed, swap(crossed, "memory: '10M'", "memory: '20M'"));
});

test('a value written over more than one line is not judged', () => {
  const folded = swap(DEPLOY, 'memory: 48Mi', 'memory: "48\n                Mi"').replace('  minReadySeconds: 5\n', '');
  assert.equal(yamlProblem(folded), null);
  refused(folded, swap(folded, 'memory: "48\n                Mi"', 'memory: "64\n                Mi"'), /it is not written on one line, plain or in quotes/);
  const block = swap(DEPLOY, 'memory: 48Mi', 'memory: |-\n                48Mi').replace('  minReadySeconds: 5\n', '');
  refused(block, swap(block, '                48Mi', '                64Mi'), /it is not written on one line, plain or in quotes/);
  // On the line below its key it is still one value on one line.
  const below = swap(DEPLOY, 'memory: 48Mi', 'memory:\n                48Mi').replace('  minReadySeconds: 5\n', '');
  harmless(below, swap(below, '                48Mi', '                64Mi'));
  // The sign of a block with nothing under it, on the last line of the file:
  // one line, and still no number.
  const ended = DEPLOY.slice(0, DEPLOY.lastIndexOf("'100M'"));
  const sign = `${ended}|`;
  assert.equal(yamlProblem(sign), null);
  refused(sign, `${ended}|-`, /containers\[1\]\.resources\.limits\.memory: it is not written on one line, plain or in quotes/);
  const last = readDocuments(sign).documents[0].knobs.find(k => k.at === `${POD}.containers[1].resources.limits.memory`);
  assert.deepEqual(last, { at: `${POD}.containers[1].resources.limits.memory`, value: '', container: 'sidecar', upTo: null });
  assert.throws(() => raiseValue(sign, { kind: 'Deployment', name: 'podinfo', at: last.at, to: '128M' }), err => err.status === 400 && /it is not written on one line, plain or in quotes/.test(err.message));
});

test('many reasons are cut, so the answer stays one a person reads', () => {
  const many = ['replicas: 1', 'minReadySeconds: 5', 'containerPort: 9898', 'successThreshold: 1', 'image: example.com/podinfo:6', 'image: example.com/sidecar:2', 'image: example.com/migrate:1', 'value: "4"']
    .reduce((text, from) => swap(text, from, from.replace(/\d+"?$/, m => (m.endsWith('"') ? '9"' : '9'))), DEPLOY);
  const verdict = judge(DEPLOY, many);
  assert.equal(verdict.changes.length, 8);
  assert.equal(verdict.reasons.length, 7);
  assert.equal(verdict.reasons.at(-1), 'and 3 more');
  // What is echoed from a file is cut and on one line.
  const long = swap(DEPLOY, 'replicas: 1', `replicas: ${'9'.repeat(500)}`);
  const cutBack = judge(long, swap(long, `replicas: ${'9'.repeat(500)}`, `replicas: ${'8'.repeat(500)}`));
  assert.equal(cutBack.changes[0].from.length, 60);
  const key = swap(DEPLOY, 'minReadySeconds: 5', `"${'k'.repeat(300)}": 5`);
  const renamed = judge(key, swap(key, `"${'k'.repeat(300)}": 5`, `"${'j'.repeat(300)}": 5`));
  assert.ok(renamed.reasons[0].length < 200, renamed.reasons[0]);
});

test('the documents of a file, and the values of the list each one has', () => {
  const both = `${CONFIG}---\n${DEPLOY}---\n${CRON}`;
  const { error, documents } = readDocuments(both);
  assert.equal(error, null);
  assert.deepEqual(documents.map(d => [d.index, d.kind, d.name, d.namespace, d.knobs.length]), [[0, 'ConfigMap', 'podinfo', null, 0], [1, 'Deployment', 'podinfo', 'demo', 22], [2, 'CronJob', 'backup', null, 4]]);
  assert.deepEqual(documents[2].knobs, [
    { at: 'spec.jobTemplate.spec.activeDeadlineSeconds', value: '1800', upTo: '3600' },
    { at: 'spec.startingDeadlineSeconds', value: '300', upTo: '600' },
    { at: 'spec.jobTemplate.spec.template.spec.terminationGracePeriodSeconds', value: '20', upTo: '40' },
    { at: 'spec.jobTemplate.spec.template.spec.containers[0].resources.limits.memory', value: '256Mi', container: 'backup', upTo: '512Mi' },
  ]);
  const knobs = Object.fromEntries(documents[1].knobs.map(k => [k.at, k]));
  assert.deepEqual(knobs[`${POD}.terminationGracePeriodSeconds`], { at: `${POD}.terminationGracePeriodSeconds`, value: '30', upTo: '60' }, 'a value of the pod names no container');
  assert.deepEqual(knobs[`${APP}.resources.limits.memory`], { at: `${APP}.resources.limits.memory`, value: '64Mi', container: 'app', upTo: '128Mi' });
  assert.deepEqual(knobs[`${APP}.resources.limits.cpu`], { at: `${APP}.resources.limits.cpu`, value: '1', container: 'app', upTo: '2' }, 'the value without its quotes');
  // A request goes no higher than its limit stands.
  assert.equal(knobs[`${APP}.resources.requests.memory`].upTo, '64Mi');
  assert.equal(knobs[`${APP}.resources.requests.cpu`].upTo, '1');
  assert.equal(knobs[`${POD}.initContainers[0].resources.requests.cpu`].container, 'migrate');
  assert.equal(knobs[`${POD}.containers[1].resources.limits.memory`].upTo, '200M');
  assert.equal(knobs[`${POD}.initContainers[0].livenessProbe.timeoutSeconds`], undefined, 'an init container has no probe on the list');
  assert.equal(knobs[`${APP}.livenessProbe.successThreshold`], undefined);

  assert.deepEqual(readDocuments('a: [1\n'), { error: 'Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1:', documents: [] });
  assert.deepEqual(readDocuments(''), { error: null, documents: [] });
  assert.deepEqual(readDocuments(undefined), { error: null, documents: [] });
  assert.deepEqual(readDocuments('- a\n- b\n').documents, [{ index: 0, kind: null, name: null, namespace: null, knobs: [] }]);
  // A container without a name still has its values.
  const nameless = swap(CRON, '            - name: backup\n              image', '            - image');
  assert.deepEqual(readDocuments(nameless).documents[0].knobs.at(-1), { at: 'spec.jobTemplate.spec.template.spec.containers[0].resources.limits.memory', value: '256Mi', container: null, upTo: '512Mi' });
});

test('how far a value may go, written the way it is written now', () => {
  const upTo = (text, at) => readDocuments(text).documents[0].knobs.find(k => k.at === at).upTo;
  const limit = `${APP}.resources.limits.memory`;
  const memory = value => upTo(swap(DEPLOY, 'memory: 64Mi ', `memory: ${value} `), limit);
  assert.equal(memory('64Mi'), '128Mi');
  assert.equal(memory('1536Mi'), '2048Mi', 'the cap, in the unit that is there');
  assert.equal(memory('1.5Gi'), '2Gi');
  assert.equal(memory('1.25Gi'), '2Gi');
  assert.equal(memory('0.6Gi'), '1.2Gi', 'a value with a fraction may keep one');
  assert.equal(memory('1900M'), '2147M', 'rounded down to a whole unit');
  assert.equal(memory('1G'), '2G');
  assert.equal(memory('2G'), null, 'the next whole unit would be over the cap');
  assert.equal(memory('2Gi'), null, 'at the cap');
  assert.equal(memory('3Gi'), null, 'over it already');
  assert.equal(memory('2097152Ki'), null);
  assert.equal(memory('1073741824'), '2147483648');
  assert.equal(memory('"64Mi"'), '128Mi');
  assert.equal(memory('0'), null, 'nothing is twice nothing');
  assert.equal(memory('1Ti'), null, 'a value that is not read');
  assert.equal(memory('&m 64Mi'), null, 'an anchor');
  const cpu = value => upTo(swap(DEPLOY, 'cpu: "1"', `cpu: ${value}`), `${APP}.resources.limits.cpu`);
  assert.equal(cpu('1500m'), '2000m');
  assert.equal(cpu('0.75'), '1.5');
  assert.equal(cpu('1.5'), '2');
  assert.equal(cpu('500m'), '1000m');
  assert.equal(cpu('2'), null);
  assert.equal(cpu('0.4'), '0.8');
  assert.equal(cpu('0.2'), null, 'the request of 0.5 would still stand above it');
  // The request: twice, the cap, or the limit, whichever is least.
  const request = (value, limitValue = '64Mi') => upTo(swap(swap(DEPLOY, 'memory: 64Mi ', `memory: ${limitValue} `), 'memory: 48Mi', `memory: ${value}`), `${APP}.resources.requests.memory`);
  assert.equal(request('16Mi'), '32Mi');
  assert.equal(request('48Mi'), '64Mi');
  assert.equal(request('64Mi'), null, 'it stands at its limit');
  assert.equal(request('600Mi', '2Gi'), '1024Mi', 'the cap of a request');
  assert.equal(request('48Mi', '1Ti'), null, 'a limit that is not read');
  assert.equal(request('48Mi', '60M'), '57Mi', 'the limit, rounded down in the unit of the request');
  const seconds = value => upTo(swap(DEPLOY, 'timeoutSeconds: 1', `timeoutSeconds: ${value}`), `${APP}.livenessProbe.timeoutSeconds`);
  assert.equal(seconds('400'), '600');
  assert.equal(seconds('600'), null);
  assert.equal(seconds('"5"'), null, 'text where a number belongs');
  const flow = swap(DEPLOY, '            requests:\n              memory: 48Mi\n              cpu: 0.5\n', '            requests: { memory: 48Mi, cpu: 0.5 }\n');
  assert.equal(upTo(flow, `${APP}.resources.requests.memory`), null, 'in a flow mapping');
  assert.equal(upTo(flow, limit), '128Mi');
});

test('what the list offers is what the judge lets through, and one step more is not', () => {
  // One step up from a value, in the last place it is written to.
  const step = value => {
    const [, whole, fraction, suffix] = /^(\d+)(?:\.(\d+))?(\D*)$/.exec(value);
    if (fraction === undefined) return `${BigInt(whole) + 1n}${suffix}`;
    const bumped = (BigInt(whole + fraction.padEnd(3, '0')) + 1n).toString().padStart(4, '0');
    return `${bumped.slice(0, -3)}.${bumped.slice(-3)}${suffix}`;
  };
  assert.equal(step('128Mi'), '129Mi');
  assert.equal(step('1.5'), '1.501');
  assert.equal(step('0.5Gi'), '0.501Gi');
  let tried = 0;
  const variants = [
    DEPLOY, CRON, JOB,
    swap(DEPLOY, 'memory: 64Mi ', 'memory: 1536Mi '),
    swap(DEPLOY, 'memory: 64Mi ', 'memory: 1.25Gi '),
    swap(swap(DEPLOY, 'memory: 64Mi ', 'memory: 0.6Gi '), 'memory: 48Mi', 'memory: 0.35Gi'),
    swap(swap(DEPLOY, 'memory: 64Mi ', 'memory: 1900M '), 'memory: 48Mi', 'memory: 999M'),
    swap(swap(DEPLOY, 'cpu: "1"', 'cpu: "1.5"'), 'cpu: 0.5', 'cpu: 0.75'),
    swap(swap(DEPLOY, 'cpu: "1"', 'cpu: 1500m'), 'cpu: 0.5', 'cpu: 800m'),
    swap(swap(DEPLOY, 'timeoutSeconds: 1', 'timeoutSeconds: 350'), 'failureThreshold: 3', 'failureThreshold: 31'),
    swap(swap(CRON, 'activeDeadlineSeconds: 1800', 'activeDeadlineSeconds: 9000'), 'startingDeadlineSeconds: 300', 'startingDeadlineSeconds: 1900'),
  ];
  for (const text of variants) {
    const [doc] = readDocuments(text).documents;
    for (const knob of doc.knobs.filter(k => k.upTo !== null)) {
      const raised = raiseValue(text, { kind: doc.kind, name: doc.name, at: knob.at, to: knob.upTo });
      assert.deepEqual(judgeFix([{ path: FILE, before: text, after: raised.text }]).reasons, [], `${knob.at} to ${knob.upTo}`);
      let over;
      try {
        over = raiseValue(text, { kind: doc.kind, name: doc.name, at: knob.at, to: step(knob.upTo) });
      } catch (err) {
        assert.equal(err.status, 400);
        over = null;
      }
      if (over) assert.equal(judgeFix([{ path: FILE, before: text, after: over.text }]).harmless, false, `${knob.at} to ${step(knob.upTo)}`);
      tried += 1;
    }
    // And a value the list offers nothing for is one the judge would refuse to double.
    for (const knob of doc.knobs.filter(k => k.upTo === null)) {
      assert.throws(() => {
        const twice = raiseValue(text, { kind: doc.kind, name: doc.name, at: knob.at, to: knob.value.replace(/^\d+/, n => String(Number(n) * 2)) });
        if (!judgeFix([{ path: FILE, before: text, after: twice.text }]).harmless) throw Object.assign(new Error('the judge refuses'), { status: 400 });
      }, err => err.status === 400, `${knob.at} stands at ${knob.value}`);
    }
  }
  assert.ok(tried > 100, `${tried} values were tried`);
});

test('one value is written into a text, and every other byte stays', () => {
  const at = `${APP}.resources.limits.memory`;
  const raised = raiseValue(DEPLOY, { kind: 'Deployment', name: 'podinfo', at, to: '128Mi' });
  assert.deepEqual({ ...raised, text: null }, { text: null, from: '64Mi', to: '128Mi', field: 'resources.limits.memory' });
  assert.equal(raised.text, swap(DEPLOY, 'memory: 64Mi ', 'memory: 128Mi '));
  // The quotes of the value stay, of either kind.
  assert.equal(raiseValue(DEPLOY, { kind: 'Deployment', name: 'podinfo', at: `${APP}.resources.limits.cpu`, to: '2' }).text, swap(DEPLOY, 'cpu: "1"', 'cpu: "2"'));
  assert.equal(raiseValue(DEPLOY, { kind: 'Deployment', name: 'podinfo', at: `${POD}.containers[1].resources.limits.memory`, to: '150M' }).text, swap(DEPLOY, "memory: '100M'", "memory: '150M'"));
  assert.equal(raiseValue(DEPLOY, { kind: 'Deployment', name: 'podinfo', at: `${APP}.livenessProbe.timeoutSeconds`, to: '2' }).field, 'livenessProbe.timeoutSeconds');
  assert.equal(raiseValue(DEPLOY, { kind: 'Deployment', name: 'podinfo', at: `${POD}.terminationGracePeriodSeconds`, to: '45' }).field, 'terminationGracePeriodSeconds');
  assert.equal(raiseValue(CRON, { kind: 'CronJob', name: 'backup', at: 'spec.startingDeadlineSeconds', to: '400' }).field, 'startingDeadlineSeconds');
  // Windows line ends, a byte order mark and the other documents are bytes like any other.
  const windows = `\uFEFF${CONFIG}---\n${DEPLOY}`.replaceAll('\n', '\r\n');
  assert.equal(raiseValue(windows, { kind: 'Deployment', name: 'podinfo', at, to: '100Mi' }).text, swap(windows, 'memory: 64Mi ', 'memory: 100Mi '));

  const no = (text, change, why) => assert.throws(() => raiseValue(text, { kind: 'Deployment', name: 'podinfo', at, to: '128Mi', ...change }), err => err.status === 400 && why.test(err.message), String(why));
  no(DEPLOY, { name: 'nobody' }, /no document in the file is Deployment nobody/);
  no(DEPLOY, { kind: 'StatefulSet' }, /no document in the file is StatefulSet podinfo/);
  no(DEPLOY, { kind: undefined, name: undefined }, /no document in the file is/);
  no(`${CONFIG}---\n${swap(CONFIG, 'kind: ConfigMap', 'kind: Secret')}`, { kind: null, name: null }, /no document in the file is/);
  no(`${DEPLOY}---\n${DEPLOY}`, {}, /2 documents in the file are Deployment podinfo; ämtli changes one it can tell apart/);
  no(CONFIG, { kind: 'ConfigMap' }, /a ConfigMap of this group is not a workload ämtli raises values in/);
  no(DEPLOY, { at: 'spec.replicas' }, /Deployment podinfo has no spec\.replicas, or it is not a value ämtli may raise; nothing is added to a file/);
  no(DEPLOY, { at: `${POD}.containers[2].resources.limits.memory` }, /has no .*containers\[2\]/);
  // No new key: the sidecar has no CPU limit, and none is written.
  no(DEPLOY, { at: `${POD}.containers[1].resources.limits.cpu` }, /nothing is added to a file/);
  for (const bad of ['', 'spec..replicas', 'spec.template.spec.containers[00].x', 'spec[00].replicas', 'spec[12345].replicas', 'spec.containers[12345]', 'spec.containers[-1]', '.spec', 'spec.', 'spec["x"]', 'spec.x y', `${'a'.repeat(201)}`, 7, undefined, null]) no(DEPLOY, { at: bad }, /is not a path as fixes_find lists it/);
  no(DEPLOY, { to: '64Mi' }, /64Mi is not above 64Mi/);
  no(DEPLOY, { to: '32Mi' }, /32Mi is not above 64Mi/);
  no(DEPLOY, { to: '129Mi' }, /129Mi is more than twice 64Mi/);
  no(swap(DEPLOY, 'memory: 64Mi ', 'memory: 1100Mi '), { to: '2049Mi' }, /2049Mi is above 2Gi/);
  no(DEPLOY, { to: undefined }, /"" is not an amount of memory/);
  no(DEPLOY, { to: 128 }, /128 is not above 64Mi/);
  assert.equal(raiseValue(swap(DEPLOY, 'timeoutSeconds: 1', 'timeoutSeconds: 5'), { kind: 'Deployment', name: 'podinfo', at: `${APP}.livenessProbe.timeoutSeconds`, to: 10 }).to, '10', 'a number is taken as it is written');
  // What is written is one value: nothing that would start a line of its own.
  for (const planted of ['128Mi\n              cpu: 8', '128Mi # and', '"128Mi"', '128Mi, x: 1', '128Mi\r', ' 128Mi', '128Mi ', '*m', '&m 128Mi', '!!str 128Mi', '{}']) no(DEPLOY, { to: planted }, /is not an amount of memory as this judge reads one/);
  no(swap(DEPLOY, 'memory: 64Mi ', 'memory: &m 64Mi '), {}, /the document uses an anchor/);
  no(swap(DEPLOY, '            requests:\n              memory: 48Mi\n              cpu: 0.5\n', '            requests: { memory: 48Mi, cpu: 0.5 }\n'), { at: `${APP}.resources.requests.memory`, to: '50Mi' }, /it sits in a flow collection/);
  no(swap(DEPLOY, 'memory: 64Mi ', 'memory: |-\n                64Mi #'), {}, /it is not written on one line/);
  no(swap(DEPLOY, 'timeoutSeconds: 1', 'timeoutSeconds: "1"'), { at: `${APP}.livenessProbe.timeoutSeconds`, to: '2' }, /it is written in quotes/);
  no('a: [1\n', {}, /the file does not parse: Flow sequence/);
  assert.throws(() => raiseValue(DEPLOY), err => err.status === 400);
});

test('whether a text is YAML at all', () => {
  assert.equal(yamlProblem(DEPLOY), null);
  assert.equal(yamlProblem(`${DEPLOY}---\n${CONFIG}`), null);
  assert.equal(yamlProblem(''), null);
  assert.equal(yamlProblem(undefined), null);
  assert.match(yamlProblem('a: 1\na: 2\n'), /^Map keys must be unique at line 2, column 1:$/);
  assert.match(yamlProblem(`${DEPLOY}---\nkind: [x\n`), /Flow sequence/);
  // A warning is not an error: an unknown tag is still YAML.
  assert.equal(yamlProblem('a: !example 1\n'), null);
  // An alias needs an anchor before it, in its own document.
  assert.equal(yamlProblem('a: &n 1\nb: *n\n'), null);
  assert.equal(yamlProblem('a: [&n 1, *n]\n'), null);
  assert.equal(yamlProblem('a: *n\n'), 'Unresolved alias *n: no anchor of that name is set before it');
  assert.equal(yamlProblem('a: *n\nb: &n 1\n'), 'Unresolved alias *n: no anchor of that name is set before it');
  assert.equal(yamlProblem('a: &n 1\n---\nb: *n\n'), 'Unresolved alias *n: no anchor of that name is set before it');
  assert.equal(yamlProblem(`a: &n 1\nb: *${'m'.repeat(60)}\n`), `Unresolved alias *${'m'.repeat(40)}: no anchor of that name is set before it`);
});
