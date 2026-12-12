import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { executionControllerConfigSchema } from '../config.schema.ts';
import type { controllerKubectl } from '../control.ts';
import type * as ChildAccess from './child-access.ts';

const host = vi.hoisted(() => ({
  optionalFact: vi.fn(),
  readFact: vi.fn(),
  saveFact: vi.fn(),
  kubectl: vi.fn<(...args: Parameters<typeof controllerKubectl>) => unknown>(),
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
vi.mock('./child-access.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildAccess>()),
  deleteOwnedResource: host.delete,
}));

const { preparationPodName, recoverPreparationPod, releasePreparationBuilder } =
  await import('./child-pod.ts');

const unit = 'malm-preparation-' + 'c'.repeat(32);
const id = 'c'.repeat(32);
const namespace = 'malm-builder';
const name = `builder-${id}`;
const intentId = randomUUID();
const uid = randomUUID();
const journal = '/var/lib/malm-controller/children/' + unit + '/builder';
const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture@127.0.0.1:1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/controller/runtime',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
  CONTROLLER_COMPUTE_IMAGE: 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_PREPARATION_NAMESPACE: 'malm-preparation',
  CONTROLLER_PREPARATION_BUILDER_NAMESPACE: namespace,
  CONTROLLER_PREPARATION_BUILDER_IMAGE: 'registry.example/malm/buildkit@sha256:' + 'd'.repeat(64),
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
  protocol: 'controller_preparation_builder_v1',
  unit,
  preparation_id: id,
  namespace,
  name,
  service_account_name: 'malm-preparation-builder',
  intent_id: intentId,
  image: 'registry.example/malm/buildkit@sha256:' + 'd'.repeat(64),
  artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
};
const createdPod = { namespace, name, intent_id: intentId, uid };

beforeEach(() => {
  vi.clearAllMocks();
  host.optionalFact.mockResolvedValue(null);
  host.kubectl.mockResolvedValue({ stdout: '' });
  host.delete.mockResolvedValue(undefined);
  host.saveFact.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('release deletes the builder pod by UID', async () => {
  host.optionalFact.mockImplementation((path: string) =>
    Promise.resolve(
      path === journal + '/intent.json'
        ? intent
        : path === journal + '/pod-created.json'
          ? createdPod
          : null,
    ),
  );

  await releasePreparationBuilder(config, unit);
  expect(host.delete.mock.calls).toStrictEqual([
    [config, journal, { kind: 'pod', namespace, name, uid }],
  ]);
});

test('release without a recorded builder intent touches nothing', async () => {
  await releasePreparationBuilder(config, unit);
  expect(host.delete).not.toHaveBeenCalled();
  expect(host.kubectl).not.toHaveBeenCalled();
});

test('recorded UIDs replaced during cleanup leave proof and release the remaining owned resources', async () => {
  const coordinatorNamespace = config.CONTROLLER_PREPARATION_NAMESPACE;
  const coordinatorName = preparationPodName(unit);
  const coordinatorUid = randomUUID();
  const coordinatorJournal = '/var/lib/malm-controller/children/' + unit;
  const replacementBuilder = randomUUID();
  const replacementCoordinator = randomUUID();
  const facts = new Map<string, unknown>([
    [journal + '/intent.json', intent],
    [journal + '/pod-created.json', createdPod],
    [
      coordinatorJournal + '/pod-created.json',
      {
        namespace: coordinatorNamespace,
        name: coordinatorName,
        intent_id: intentId,
        uid: coordinatorUid,
      },
    ],
  ]);
  host.optionalFact.mockImplementation((path: string) => Promise.resolve(facts.get(path) ?? null));
  host.readFact.mockImplementation((path: string) => Promise.resolve(facts.get(path)));
  host.saveFact.mockImplementation((path: string, value: unknown) => {
    facts.set(path, value);
    return Promise.resolve();
  });
  host.delete.mockImplementation(
    (await vi.importActual<typeof ChildAccess>('./child-access.ts')).deleteOwnedResource,
  );
  // The baseline times out without waiting a minute on its first replacement.
  vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(60_001);
  const observed = (resourceName: string, resourceUid: string) => ({
    stdout: JSON.stringify({ metadata: { name: resourceName, uid: resourceUid } }),
  });
  host.kubectl
    .mockRejectedValueOnce(new Error('UID precondition failed'))
    .mockResolvedValueOnce(observed(name, replacementBuilder))
    .mockResolvedValueOnce(observed(coordinatorName, coordinatorUid))
    .mockResolvedValueOnce({ stdout: '' })
    .mockResolvedValueOnce(observed(coordinatorName, replacementCoordinator));

  const result = await recoverPreparationPod(config, unit);

  expect(result.host).toMatchObject({
    uid: coordinatorUid,
    pod_absent: true,
    replacement_uid: replacementCoordinator,
  });
  const released = [
    [journal, 'pod', name, uid, replacementBuilder],
    [coordinatorJournal, 'pod', coordinatorName, coordinatorUid, replacementCoordinator],
  ] as const;
  expect(
    host.kubectl.mock.calls.flatMap(([, args]) => (args[0] === 'delete' ? [args[4]] : [])),
  ).toStrictEqual(
    released.map(([directory, kind, , original]) => `${directory}/${kind}-delete-${original}.json`),
  );
  for (const [directory, kind, resourceName, original, replacement] of released) {
    expect(facts.get(`${directory}/${kind}-delete-${original}.json`)).toStrictEqual({
      apiVersion: 'v1',
      kind: 'DeleteOptions',
      preconditions: { uid: original },
    });
    expect(facts.get(`${directory}/${kind}-deleted.json`)).toMatchObject({
      name: resourceName,
      uid: original,
      absent: true,
      replacement_uid: replacement,
    });
  }
});

test('a lost create receipt is adopted only through its own create fence', async () => {
  const createId = randomUUID();
  host.optionalFact.mockImplementation((path: string) =>
    Promise.resolve(
      path === journal + '/intent.json'
        ? intent
        : path === journal + '/pod-requested.json'
          ? {
              metadata: {
                namespace,
                name,
                labels: { 'malm.io/runtime-intent': intentId },
                annotations: { 'malm.io/runtime-create': createId },
              },
            }
          : null,
    ),
  );
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({
      metadata: {
        name,
        namespace,
        uid,
        labels: { 'malm.io/runtime-intent': intentId },
        annotations: { 'malm.io/runtime-create': createId },
      },
    }),
  });

  await releasePreparationBuilder(config, unit);
  expect(host.delete).toHaveBeenCalledWith(config, journal, { kind: 'pod', namespace, name, uid });
  expect(host.saveFact).toHaveBeenCalledWith(journal + '/pod-created.json', createdPod);
});

test('a foreign builder pod at the name is never adopted or deleted', async () => {
  const createId = randomUUID();
  host.optionalFact.mockImplementation((path: string) =>
    Promise.resolve(
      path === journal + '/intent.json'
        ? intent
        : path === journal + '/pod-requested.json'
          ? {
              metadata: {
                namespace,
                name,
                labels: { 'malm.io/runtime-intent': intentId },
                annotations: { 'malm.io/runtime-create': createId },
              },
            }
          : null,
    ),
  );
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({
      metadata: {
        name,
        namespace,
        uid,
        labels: { 'malm.io/runtime-intent': randomUUID() },
        annotations: { 'malm.io/runtime-create': randomUUID() },
      },
    }),
  });

  await releasePreparationBuilder(config, unit);
  expect(host.delete).not.toHaveBeenCalled();
  expect(host.saveFact).not.toHaveBeenCalled();
});
