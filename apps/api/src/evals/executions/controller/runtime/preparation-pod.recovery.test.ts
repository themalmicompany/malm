import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { executionControllerConfigSchema } from '../config.schema.ts';

const host = vi.hoisted(() => ({
  optionalFact: vi.fn(),
  readFact: vi.fn(),
  saveFact: vi.fn(),
  kubectl: vi.fn(),
  delete: vi.fn(),
}));

vi.mock('../state.ts', () => ({
  optionalControllerFact: host.optionalFact,
  readControllerFact: host.readFact,
  saveControllerFact: host.saveFact,
}));
vi.mock('../control.ts', () => ({
  controllerKubectl: host.kubectl,
  controllerKubectlArgs: () => [],
  controllerKubernetesKubeconfig: () => '/private/kubeconfig',
  kubernetesControl: vi.fn(),
}));
vi.mock('./child-access.ts', () => ({
  deleteOwnedResource: host.delete,
  ChildPodError: class ChildPodError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
      this.name = 'ChildPodError';
    }
  },
}));

import { preparationPodName, recoverPreparationPod } from './child-pod.ts';

const unit = 'malm-preparation-' + 'a'.repeat(32);
const namespace = 'malm-preparation';
const name = preparationPodName(unit);
const intentId = randomUUID();
const createdUid = randomUUID();
const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture@127.0.0.1:1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/controller/runtime',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
  CONTROLLER_COMPUTE_IMAGE: 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_PREPARATION_NAMESPACE: namespace,
  CONTROLLER_PREPARATION_COORDINATOR: 'malm-preparation-coordinator',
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
const intent = {
  protocol: 'controller_preparation_pod_v1',
  unit,
  entry: 'controller-prepare.js',
  namespace,
  name,
  intent_id: intentId,
  image: config.CONTROLLER_COMPUTE_IMAGE,
  disk_mib: 8192,
  artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
  service_account_name: 'malm-preparation-coordinator',
};
const created = { name, namespace, intent_id: intentId, uid: createdUid };
const pod = (uid: string) => ({
  metadata: {
    name,
    namespace,
    uid,
    labels: {
      'malm.io/runtime-intent': intentId,
      'malm.io/runtime-name': name,
      'app.kubernetes.io/component': 'preparation-coordinator',
    },
  },
  spec: {
    automountServiceAccountToken: false,
    serviceAccountName: 'malm-preparation-coordinator',
    containers: [
      {
        name: 'runtime',
        image: config.CONTROLLER_COMPUTE_IMAGE,
        volumeMounts: [
          { name: 'workspace', mountPath: '/workspace' },
          { name: 'coordinator-token', mountPath: '/token', readOnly: true },
        ],
      },
    ],
    volumes: [],
  },
  status: { phase: 'Running' },
});
const absence = {
  name,
  uid: createdUid,
  absent: true,
  observed_at: new Date().toISOString(),
};

/** Compare a proof exactly while checking its observation time separately. */
const withoutObservedAt = (host: { observed_at: string }) => {
  const rest: { observed_at?: string } & Record<string, unknown> = { ...host };
  delete rest.observed_at;
  return rest;
};

/** Builder facts live in `<journal>/builder`, so only the coordinator journal is mocked here. */
const journal = join('/var/lib/malm-controller', 'children', unit);
const coordinatorFact =
  (read: (path: string) => unknown) =>
  (path: string): Promise<unknown> =>
    Promise.resolve(
      path.startsWith(journal + '/') && !path.startsWith(journal + '/builder/') ? read(path) : null,
    );

beforeEach(() => {
  vi.clearAllMocks();
  host.optionalFact.mockImplementation(
    coordinatorFact((path: string) =>
      path.endsWith('intent.json') ? intent : path.endsWith('pod-created.json') ? created : null,
    ),
  );
  host.readFact.mockResolvedValue(absence);
  host.kubectl.mockResolvedValue({ stdout: '' });
});

test('recovery deletes the recorded UID and proves the pod absent', async () => {
  host.kubectl.mockResolvedValue({ stdout: JSON.stringify(pod(createdUid)) });

  const recovered = await recoverPreparationPod(config, unit);
  expect(recovered.created).toBe(true);
  expect(withoutObservedAt(recovered.host)).toStrictEqual({
    kind: 'pod',
    protocol: 'controller_preparation_pod_v1',
    unit,
    namespace,
    name,
    uid: createdUid,
    pod_absent: true,
  });
  expect(Date.parse(recovered.host.observed_at)).not.toBeNaN();
  expect(host.delete).toHaveBeenCalledWith(
    config,
    expect.any(String),
    'pod',
    namespace,
    name,
    createdUid,
  );
});

test('an already-deleted pod is proven with a fresh observation, not a stale fact', async () => {
  const stale = new Date(Date.now() - 120000).toISOString();
  const recorded = { ...absence, observed_at: stale };
  host.optionalFact.mockImplementation(
    coordinatorFact((path: string) =>
      path.endsWith('intent.json')
        ? intent
        : path.endsWith('pod-created.json')
          ? created
          : path.endsWith('pod-deleted.json')
            ? recorded
            : null,
    ),
  );
  host.readFact.mockResolvedValue(recorded);
  host.kubectl.mockResolvedValue({ stdout: '' });

  const before = Date.now();
  const recovered = await recoverPreparationPod(config, unit);
  expect(recovered.created).toBe(true);
  expect(recovered.host.observed_at).not.toBe(stale);
  expect(Date.parse(recovered.host.observed_at)).toBeGreaterThanOrEqual(before);
  expect(Date.now() - Date.parse(recovered.host.observed_at)).toBeLessThan(60000);
  expect(host.delete).not.toHaveBeenCalled();
});

test('a same-name pod with another UID is recorded and ends terminal, untouched', async () => {
  const replacement = randomUUID();
  host.kubectl.mockResolvedValue({ stdout: JSON.stringify(pod(replacement)) });

  const recovered = await recoverPreparationPod(config, unit);
  expect(recovered.created).toBe(true);
  expect(withoutObservedAt(recovered.host)).toStrictEqual({
    kind: 'pod',
    protocol: 'controller_preparation_pod_v1',
    unit,
    namespace,
    name,
    uid: createdUid,
    pod_absent: true,
    replacement_uid: replacement,
  });
  expect(Date.parse(recovered.host.observed_at)).not.toBeNaN();
  expect(host.delete).not.toHaveBeenCalled();
});

test('without a create UID, recovery proves the deterministic name absent', async () => {
  host.optionalFact.mockImplementation(
    coordinatorFact((path: string) => (path.endsWith('intent.json') ? intent : null)),
  );

  const recovered = await recoverPreparationPod(config, unit);
  expect(recovered.created).toBe(false);
  expect(Date.parse(recovered.host.observed_at)).not.toBeNaN();
  expect(recovered.host).toStrictEqual({
    kind: 'pod',
    protocol: 'controller_preparation_pod_v1',
    unit,
    namespace,
    name,
    pod_absent: true,
    observed_at: recovered.host.observed_at,
  });
  expect(host.kubectl).toHaveBeenCalledWith(config, [
    '-n',
    namespace,
    'get',
    'pod',
    name,
    '--ignore-not-found',
    '-o',
    'json',
  ]);
  expect(host.delete).not.toHaveBeenCalled();
});

test('a pod at the deterministic name without a create fence is foreign and ends terminal', async () => {
  host.optionalFact.mockImplementation(
    coordinatorFact((path: string) => (path.endsWith('intent.json') ? intent : null)),
  );
  host.kubectl.mockResolvedValue({ stdout: JSON.stringify(pod(createdUid)) });

  const recovered = await recoverPreparationPod(config, unit);
  expect(recovered.created).toBe(false);
  expect(recovered.host).toStrictEqual({
    kind: 'pod',
    protocol: 'controller_preparation_pod_v1',
    unit,
    namespace,
    name,
    pod_absent: true,
    replacement_uid: createdUid,
    observed_at: recovered.host.observed_at,
  });
  expect(host.delete).not.toHaveBeenCalled();
});

const createId = randomUUID();
const request = {
  metadata: {
    namespace,
    name,
    labels: { 'malm.io/runtime-intent': intentId },
    annotations: { 'malm.io/runtime-create': createId },
  },
};
const fenced = (extra: { path: string; value: unknown }) =>
  coordinatorFact((path: string) =>
    path.endsWith('intent.json')
      ? intent
      : path.endsWith('pod-created.json')
        ? null
        : path.endsWith(extra.path)
          ? extra.value
          : null,
  );

test('a create fence with a lost receipt is adopted, deleted by UID and terminal', async () => {
  host.optionalFact.mockImplementation(fenced({ path: 'pod-requested.json', value: request }));
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({
      ...pod(createdUid),
      metadata: {
        ...pod(createdUid).metadata,
        annotations: { 'malm.io/runtime-create': createId },
      },
    }),
  });

  const recovered = await recoverPreparationPod(config, unit);
  expect(recovered.created).toBe(true);
  expect(withoutObservedAt(recovered.host)).toStrictEqual({
    kind: 'pod',
    protocol: 'controller_preparation_pod_v1',
    unit,
    namespace,
    name,
    uid: createdUid,
    pod_absent: true,
  });
  expect(Date.parse(recovered.host.observed_at)).not.toBeNaN();
  expect(host.saveFact).toHaveBeenCalledWith(expect.stringContaining('pod-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: createdUid,
  });
  expect(host.delete).toHaveBeenCalledWith(
    config,
    expect.any(String),
    'pod',
    namespace,
    name,
    createdUid,
  );
});

test('a create fence with no pod proves absence and ends terminal', async () => {
  host.optionalFact.mockImplementation(fenced({ path: 'pod-requested.json', value: request }));
  host.kubectl.mockResolvedValue({ stdout: '' });

  const recovered = await recoverPreparationPod(config, unit);
  expect(recovered.created).toBe(false);
  expect(withoutObservedAt(recovered.host)).toStrictEqual({
    kind: 'pod',
    protocol: 'controller_preparation_pod_v1',
    unit,
    namespace,
    name,
    pod_absent: true,
  });
  expect(Date.parse(recovered.host.observed_at)).not.toBeNaN();
  expect(host.delete).not.toHaveBeenCalled();
});

test('a create fence held by a different intent is recorded and ends terminal', async () => {
  const replacement = randomUUID();
  host.optionalFact.mockImplementation(fenced({ path: 'pod-requested.json', value: request }));
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({
      ...pod(replacement),
      metadata: {
        ...pod(replacement).metadata,
        labels: { ...pod(replacement).metadata.labels, 'malm.io/runtime-intent': randomUUID() },
        annotations: { 'malm.io/runtime-create': randomUUID() },
      },
    }),
  });

  const recovered = await recoverPreparationPod(config, unit);
  expect(recovered.created).toBe(false);
  expect(withoutObservedAt(recovered.host)).toStrictEqual({
    kind: 'pod',
    protocol: 'controller_preparation_pod_v1',
    unit,
    namespace,
    name,
    pod_absent: true,
    replacement_uid: replacement,
  });
  expect(Date.parse(recovered.host.observed_at)).not.toBeNaN();
  expect(host.delete).not.toHaveBeenCalled();
});
