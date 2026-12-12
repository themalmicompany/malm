import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { executionControllerConfigSchema } from '../config.schema.ts';
import { childName } from './child.schema.ts';
import { childAccessObjects } from './child-access-objects.ts';
import { prepareChildPod } from './child-pod.ts';
import { host } from './child-pod-host.fixture.ts';

export const artifact = 'a'.repeat(64);
export const image = 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64);
export const namespace = 'malm-rehearsal';
export const unit = 'malm-report-' + 'c'.repeat(32);
export const directory = '/var/lib/malm-controller/reports/' + 'c'.repeat(32) + '/runtime';
export const policyUid = randomUUID();
export const podUid = randomUUID();
export const nodeUid = randomUUID();
export const intentId = randomUUID();
export const accessUids = {
  serviceaccount: randomUUID(),
  role: randomUUID(),
  rolebinding: randomUUID(),
  clusterrole: randomUUID(),
  clusterrolebinding: randomUUID(),
};
export const reviewer = 'trial-' + 'e'.repeat(32);
export const reviewerNode = 'node-reviewer';
export const now = '2026-11-26T10:00:00.000Z';
export const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: artifact,
  CONTROLLER_COMPUTE_IMAGE: image,
  CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443"]',
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_CHILD_HOME: '/private/home',
  CONTROLLER_REHEARSAL: '1',
  CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
  CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
  CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
  CONTROLLER_ADMISSION_ENABLED: '0',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'test',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'fixture-access-key',
  S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
});
export const name = childName(unit);
export const journal = join('/var/lib/malm-controller', 'children', unit);

export const labels = {
  'malm.io/runtime-intent': intentId,
  'malm.io/runtime-name': name,
  'malm-runtime': 'child',
};
export const policy = {
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: { name, namespace, uid: policyUid, labels },
  spec: {
    podSelector: { matchLabels: { 'malm.io/runtime-name': name, 'malm-runtime': 'child' } },
    policyTypes: ['Ingress', 'Egress'],
    ingress: [],
    egress: [],
  },
};
export const observedPod = (overrides: Record<string, unknown> = {}) => ({
  metadata: { name, namespace, uid: podUid, labels: currentPodLabels() },
  spec: {
    nodeName: 'node-a',
    automountServiceAccountToken: false,
    // Kubernetes records the namespace default ServiceAccount on a pod created
    // without one (verified with `kubectl create --dry-run=server` on k3s).
    serviceAccountName: 'default',
    nodeSelector: { 'malm.io/child-pids': '192' },
    tolerations: [
      { key: 'malm.io/child-pids', operator: 'Equal', value: '192', effect: 'NoSchedule' },
    ],
    containers: [
      {
        name: 'runtime',
        image,
        volumeMounts: [{ name: 'workspace', mountPath: directory }],
      },
    ],
    volumes: [
      { name: 'workspace', emptyDir: {} },
      { name: 'scratch', emptyDir: {} },
    ],
  },
  status: {
    phase: 'Running',
    containerStatuses: [{ name: 'runtime', ready: true, restartCount: 0 }],
  },
  ...overrides,
});
export const node = {
  metadata: { name: 'node-a', uid: nodeUid },
  status: { conditions: [{ type: 'Ready', status: 'True' }] },
};

export const kubectl = (stdout: unknown) => Promise.resolve({ stdout: JSON.stringify(stdout) });
export const currentPodLabels = () => {
  const value = host.facts.get(join(journal, 'intent.json'));
  const intent =
    typeof value === 'object' &&
    value !== null &&
    'intent_id' in value &&
    typeof value.intent_id === 'string'
      ? value.intent_id
      : intentId;
  return { ...labels, 'malm.io/runtime-intent': intent };
};
export const currentPolicy = () => ({
  ...policy,
  metadata: { ...policy.metadata, labels: currentPodLabels() },
});
export const currentIntent = () => currentPodLabels()['malm.io/runtime-intent'];

/** The access kind a `get` reads, checked in this order so `clusterrole` never shadows its binding. */
const accessKindOf = (line: string) =>
  (['clusterrolebinding', 'clusterrole', 'serviceaccount', 'rolebinding'] as const).find((kind) =>
    line.includes('get ' + kind),
  ) ?? (/\bget role\b/u.test(line) ? ('role' as const) : undefined);

export const observedAccess = (line: string) => {
  const kind = accessKindOf(line);
  if (!kind) {
    return null;
  }
  const intent = currentIntent();
  const objects = childAccessObjects({
    namespace,
    name,
    intent,
    reviewer,
    node: reviewerNode,
  });
  const cluster = kind === 'clusterrole' || kind === 'clusterrolebinding';
  const metadata = {
    ...(cluster ? {} : { namespace }),
    name,
    uid: accessUids[kind],
    labels: { ...labels, 'malm.io/runtime-intent': intent },
  };
  return { ...objects[kind], metadata };
};
const requestIdentity = (request: object) => {
  if ('identity' in request && typeof request.identity === 'object' && request.identity !== null) {
    return request.identity;
  }
  throw new Error('Child stop request requires its identity.');
};

export const prepare = (signal: AbortSignal = new AbortController().signal) =>
  prepareChildPod(config, { unit, entry: 'controller-report.js', directory, diskMiB: 128 }, signal);

/** A report child's intent; an online reviewer's objects are created over kubectl instead. */
export const prepareIntent = (intent: string, profile: 'offline' | 'online' = 'offline') => ({
  protocol: 'controller_child_pod_v1',
  unit,
  entry: profile === 'online' ? 'controller-analysis.js' : 'controller-report.js',
  namespace,
  name,
  intent_id: intent,
  image,
  disk_mib: 128,
  artifact_sha256: artifact,
  ...(profile === 'offline' ? { environment: { profile, directory } } : {}),
});

/** The environment's scope for the report child, as its intent records it. */
export const environmentPod = (intent: string) => ({
  namespace,
  name,
  intent_id: intent,
  image,
  profile: 'offline' as const,
  directory,
});

export const childStopProof = (prepared: Awaited<ReturnType<typeof prepare>>) => ({
  identity: {
    namespace: prepared.namespace,
    name: prepared.name,
    uid: prepared.uid,
    node_name: prepared.node_name,
    node_uid: prepared.node_uid,
    policy_uid: prepared.policy_uid,
    pod_pids_limit: 192 as const,
  },
  node_runtime_absent: true as const,
  policy_absent: true as const,
  observed_at: now,
});

const createdUids: Record<string, string> = {
  networkpolicy: policyUid,
  pod: podUid,
  ...accessUids,
};

/**
 * Journal the create fence and receipt the way `createOwnedResource` does. The
 * request records the metadata the controller reads back from it: the object's
 * name, namespace, current intent labels and its create annotation.
 */
const createDouble = (
  _config: unknown,
  { journal: at, kind }: { journal: string; kind: string },
) => {
  const uid = createdUids[kind];
  if (!uid) {
    throw new Error('The child-pod fixture has no UID for ' + kind + '.');
  }
  host.facts.set(join(at, kind + '-requested.json'), {
    metadata: {
      ...(kind === 'clusterrole' || kind === 'clusterrolebinding' ? {} : { namespace }),
      name,
      labels: currentPodLabels(),
      annotations: { 'malm.io/runtime-create': randomUUID() },
    },
  });
  host.facts.set(join(at, kind + '-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid,
  });
  return Promise.resolve(uid);
};

const kubectlDouble = (_config: unknown, args: string[]) => {
  const line = args.join(' ');
  if (line.includes('proxy/configz')) {
    return kubectl({ kubeletconfig: { podPidsLimit: 192 } });
  }
  if (line.includes('get node')) {
    return kubectl(node);
  }
  if (line.includes('get pod')) {
    return kubectl(observedPod());
  }
  if (line.includes('get networkpolicy')) {
    return kubectl(currentPolicy());
  }
  const access = observedAccess(line);
  if (access) {
    return kubectl(access);
  }
  return Promise.resolve({ stdout: '' });
};

/** Reset every double to an admitted cluster: placed pod, Ready node and 192-pid kubelet. */
export const resetChildPodHost = () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
  host.facts.clear();
  host.mkdir.mockResolvedValue(undefined);
  host.readdir.mockResolvedValue([
    { name: 'intent.json', isDirectory: () => false },
    { name: 'pod-created.json', isDirectory: () => false },
    { name: 'pod-stopped.json', isDirectory: () => false },
  ]);
  host.rename.mockResolvedValue(undefined);
  host.create.mockImplementation(createDouble);
  host.child.place.mockResolvedValue({
    namespace,
    name,
    uid: podUid,
    policy_uid: policyUid,
    node_name: 'node-a',
    node_uid: nodeUid,
    observed_pod_pids_limit: 192,
  });
  host.child.discard.mockResolvedValue({
    pod_uid: podUid,
    policy_uid: policyUid,
    foreign_uids: [],
  });
  host.child.stage.mockResolvedValue({ staged_bytes: 0 });
  host.kubectl.mockImplementation(kubectlDouble);
  host.control.mockImplementation((_config, request) => {
    const identity = requestIdentity(request);
    return Promise.resolve({
      identity,
      node_runtime_absent: true,
      policy_absent: true,
      observed_at: now,
    });
  });
};
