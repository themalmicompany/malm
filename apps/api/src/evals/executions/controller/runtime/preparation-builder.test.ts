import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, expect, test, vi, type Mock } from 'vitest';
import type * as ComputeAccess from './compute-access.ts';
import type * as ChildAccess from './child-access.ts';
import { executionControllerConfigSchema } from '../config.schema.ts';

// The controller bounds its state path for the runtime socket, so this fixture
// keeps a short prefix.
const stateDirectory = mkdtempSync('/tmp/malm-b-');
afterAll(() => {
  rmSync(stateDirectory, { recursive: true, force: true });
});

const builderUid = randomUUID();
const coordinatorUid = randomUUID();
const nodeUid = randomUUID();
/** The read-back shape each guard test mutates before the fixture is observed. */
type BuilderPodReadBack = {
  metadata: { labels: Record<string, string> };
  spec: { containers: { name: string; image: string }[]; volumes: unknown[] };
};

const mock = vi.hoisted(
  (): {
    saved: Map<string, unknown>;
    creates: Array<{
      kind: string;
      identity: { namespace?: string; name: string; intent_id: string };
      body: unknown;
    }>;
    kubectl: Mock<(config: unknown, args: string[]) => Promise<{ stdout: string }>>;
    deleteOwned: Mock<(...args: unknown[]) => Promise<void>>;
    failCoordinator: boolean;
    builderPodPatcher: ((pod: BuilderPodReadBack) => unknown) | undefined;
  } => ({
    saved: new Map<string, unknown>(),
    creates: new Array<{
      kind: string;
      identity: { namespace?: string; name: string; intent_id: string };
      body: unknown;
    }>(),
    kubectl: vi.fn(),
    deleteOwned: vi.fn(),
    failCoordinator: false,
    builderPodPatcher: undefined,
  }),
);

/** The intent id the fixture saved at this path; tests read it instead of a cast. */
const intentIdAt = (path: string) => {
  const value = mock.saved.get(path);
  if (
    typeof value === 'object' &&
    value !== null &&
    'intent_id' in value &&
    typeof value.intent_id === 'string'
  ) {
    return value.intent_id;
  }
  throw new Error('The fixture has no saved intent at ' + path);
};

vi.mock('../state.ts', () => ({
  optionalControllerFact: vi.fn((path: string) => Promise.resolve(mock.saved.get(path) ?? null)),
  readControllerFact: vi.fn(),
  saveControllerFact: vi.fn((path: string, value: unknown) => {
    mock.saved.set(path, value);
    return Promise.resolve();
  }),
}));
vi.mock('../control.ts', () => ({
  controllerKubectl: mock.kubectl,
  controllerKubectlArgs: () => [],
  controllerKubernetesKubeconfig: () => '/private/kubeconfig',
  kubernetesControl: vi.fn(),
}));
vi.mock('./compute-access.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ComputeAccess>()),
  createComputeResource: vi.fn(
    (
      _config: unknown,
      journal: string,
      kind: string,
      identity: { namespace?: string; name: string; intent_id: string },
      body: unknown,
    ) => {
      mock.creates.push({ kind, identity, body });
      if (mock.failCoordinator && identity.namespace === 'malm-preparation') {
        return Promise.reject(new Error('coordinator create failed'));
      }
      const uid = identity.namespace === 'malm-builder' ? builderUid : coordinatorUid;
      mock.saved.set(join(journal, kind + '-created.json'), { ...identity, uid });
      return Promise.resolve(uid);
    },
  ),
}));
vi.mock('./child-access.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildAccess>()),
  deleteOwnedResource: mock.deleteOwned,
}));

const {
  preparationBuilderPodManifest,
  preparationBuilderPodName,
  preparationId,
  preparationPodName,
  preparePreparationPod,
} = await import('./child-pod.ts');

const unit = 'malm-preparation-' + 'c'.repeat(32);
const id = preparationId(unit);
const builderNamespace = 'malm-builder';
const preparationNamespace = 'malm-preparation';
const builderName = preparationBuilderPodName(id);
const coordinatorName = preparationPodName(unit);
const builderImage = 'registry.example.test/malm/buildkit@sha256:' + 'd'.repeat(64);
const image = 'registry.example.test/malm/eval/compute@sha256:' + 'b'.repeat(64);
const builderIntentPath = join(stateDirectory, 'children', unit, 'builder', 'intent.json');
const coordinatorIntentPath = join(stateDirectory, 'children', unit, 'intent.json');
const builderJournal = join(stateDirectory, 'children', unit, 'builder');

const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: stateDirectory,
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture@127.0.0.1:1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/controller/runtime',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
  CONTROLLER_COMPUTE_IMAGE: image,
  CONTROLLER_PREPARATION_NAMESPACE: preparationNamespace,
  CONTROLLER_PREPARATION_COORDINATOR: 'malm-preparation-coordinator',
  CONTROLLER_PREPARATION_BUILDER_NAMESPACE: builderNamespace,
  CONTROLLER_PREPARATION_BUILDER_IMAGE: builderImage,
  CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443"]',
  CONTROLLER_REGISTRY_ENDPOINT: 'https://registry.example.test',
  CONTROLLER_REGISTRY_CA_FILE: '/private/registry-ca.crt',
  CONTROLLER_REGISTRY_CERT_FILE: '/private/registry.crt',
  CONTROLLER_REGISTRY_KEY_FILE: '/private/registry.key',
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

const kubectl = (stdout: unknown) => Promise.resolve({ stdout: JSON.stringify(stdout) });

const builderPod = (intent: string) => ({
  metadata: {
    name: builderName,
    namespace: builderNamespace,
    uid: builderUid,
    labels: {
      'malm.io/runtime-intent': intent,
      'app.kubernetes.io/component': 'preparation-builder',
      'malm.io/preparation-id': id,
    },
  },
  spec: {
    automountServiceAccountToken: false,
    serviceAccountName: 'malm-preparation-builder',
    containers: [{ name: 'buildkitd', image: builderImage }],
    volumes: [
      { name: 'buildkit', emptyDir: { sizeLimit: '8192Mi' } },
      { name: 'workspace', emptyDir: { sizeLimit: '8192Mi' } },
    ],
  },
  status: {
    phase: 'Running',
    podIP: '10.42.0.9',
    containerStatuses: [{ name: 'buildkitd', ready: true, restartCount: 0 }],
  },
});

const coordinatorPod = (intent: string) => ({
  metadata: {
    name: coordinatorName,
    namespace: preparationNamespace,
    uid: coordinatorUid,
    labels: {
      'malm.io/runtime-intent': intent,
      'malm.io/runtime-name': coordinatorName,
      'app.kubernetes.io/component': 'preparation-coordinator',
      'malm.io/preparation-id': id,
    },
  },
  spec: {
    nodeName: 'node-a',
    automountServiceAccountToken: false,
    serviceAccountName: 'malm-preparation-coordinator',
    containers: [
      {
        name: 'runtime',
        image,
        volumeMounts: [{ name: 'coordinator-token', mountPath: '/token', readOnly: true }],
      },
    ],
    volumes: [
      {
        name: 'coordinator-token',
        projected: { sources: [{ serviceAccountToken: { path: 'token' } }] },
      },
    ],
  },
  status: {
    phase: 'Running',
    containerStatuses: [{ name: 'runtime', ready: true, restartCount: 0 }],
  },
});

const installKubectl = () => {
  mock.kubectl.mockImplementation((_config: unknown, args: string[]) => {
    const line = args.join(' ');
    if (line === `-n ${builderNamespace} get pod ${builderName} -o json`) {
      const pod = builderPod(intentIdAt(builderIntentPath));
      return kubectl(mock.builderPodPatcher ? mock.builderPodPatcher(pod) : pod);
    }
    if (line === `-n ${preparationNamespace} get pod ${coordinatorName} -o json`) {
      return kubectl(coordinatorPod(intentIdAt(coordinatorIntentPath)));
    }
    if (line === 'get node node-a -o json') {
      return kubectl({
        metadata: { name: 'node-a', uid: nodeUid },
        status: { conditions: [{ type: 'Ready', status: 'True' }] },
      });
    }
    if (line === 'get --raw /api/v1/nodes/node-a/proxy/configz') {
      return kubectl({ kubeletconfig: { podPidsLimit: 128 } });
    }
    return Promise.resolve({ stdout: '' });
  });
};

const budget = { cpuMillis: 1750, memoryMiB: 1536 };
const prepare = (diskMiB = 8192) =>
  preparePreparationPod(
    config,
    { ...budget, unit, directory: '/var/lib/malm/work/preparation', diskMiB },
    new AbortController().signal,
  );

beforeEach(() => {
  mock.saved.clear();
  mock.creates.length = 0;
  mock.deleteOwned.mockClear();
  mock.failCoordinator = false;
  mock.builderPodPatcher = undefined;
  installKubectl();
});

/** The builder manifest has no Secret, no token and only the pinned image. */
test.each([
  ['required', { type: 'Localhost', localhostProfile: 'malm-buildkit-userns-v1' }],
  ['local-unavailable', { type: 'Unconfined' }],
] as const)(
  'the %s builder pod spec carries no credential and only the pinned rootless image',
  (apparmor, appArmorProfile) => {
    const intent = randomUUID();
    expect(
      preparationBuilderPodManifest({
        image: builderImage,
        preparationId: id,
        intent,
        name: builderName,
        namespace: builderNamespace,
        serviceAccountName: 'malm-preparation-builder',
        apparmor,
        diskMiB: 8192,
        ...budget,
      }),
    ).toStrictEqual({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        namespace: builderNamespace,
        name: builderName,
        labels: {
          'malm.io/runtime-intent': intent,
          'malm.io/runtime-name': builderName,
          'malm.io/preparation-id': id,
          'app.kubernetes.io/component': 'preparation-builder',
        },
      },
      spec: {
        restartPolicy: 'Never',
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        terminationGracePeriodSeconds: 5,
        serviceAccountName: 'malm-preparation-builder',
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 1000,
          runAsGroup: 1000,
          fsGroup: 1000,
          seccompProfile: { type: 'Unconfined' },
          appArmorProfile,
        },
        containers: [
          {
            name: 'buildkitd',
            image: builderImage,
            args: [
              '--oci-worker-no-process-sandbox',
              '--addr',
              'unix:///home/user/.local/share/buildkit/malm.sock',
            ],
            env: [
              {
                name: 'MALM_RUNTIME_POD_UID',
                valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } },
              },
              {
                name: 'MALM_PREPARATION_BUILDER_ADDRESS',
                value: 'unix:///home/user/.local/share/buildkit/malm.sock',
              },
            ],
            readinessProbe: {
              exec: {
                command: [
                  '/usr/bin/buildctl',
                  '--addr',
                  'unix:///home/user/.local/share/buildkit/malm.sock',
                  'debug',
                  'workers',
                ],
              },
              initialDelaySeconds: 5,
              periodSeconds: 10,
              timeoutSeconds: 5,
            },
            resources: {
              requests: { cpu: '1750m', memory: '1536Mi', 'ephemeral-storage': '8192Mi' },
              limits: { cpu: '1750m', memory: '1536Mi', 'ephemeral-storage': '8192Mi' },
            },
            volumeMounts: [
              { name: 'buildkit', mountPath: '/home/user/.local/share/buildkit' },
              { name: 'workspace', mountPath: '/builder' },
            ],
          },
        ],
        volumes: [
          { name: 'buildkit', emptyDir: { sizeLimit: '8192Mi' } },
          { name: 'workspace', emptyDir: { sizeLimit: '8192Mi' } },
        ],
      },
    });
  },
);

test('the isolated builder pod exists before the coordinator pod is created', async () => {
  const pod = await prepare();

  expect(
    mock.creates.map(({ kind, identity }) => [kind, identity.namespace, identity.name]),
  ).toStrictEqual([
    ['pod', builderNamespace, builderName],
    ['pod', preparationNamespace, coordinatorName],
  ]);
  const intentId = mock.creates[0]?.identity.intent_id;
  expect(intentId).toMatch(/^[0-9a-f-]{36}$/u);
  expect(mock.creates[1]?.identity.intent_id).toBe(intentId);

  expect(mock.creates[0]?.body).toMatchObject({
    spec: {
      containers: [
        {
          args: [
            '--oci-worker-no-process-sandbox',
            '--addr',
            'unix:///home/user/.local/share/buildkit/malm.sock',
          ],
          env: [
            {
              name: 'MALM_RUNTIME_POD_UID',
              valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } },
            },
            {
              name: 'MALM_PREPARATION_BUILDER_ADDRESS',
              value: 'unix:///home/user/.local/share/buildkit/malm.sock',
            },
          ],
        },
      ],
    },
  });
  const coordinator = JSON.stringify(mock.creates[1]?.body);
  expect(coordinator).toContain('"malm.io/preparation-id":"' + id + '"');
  expect(coordinator).not.toContain('MALM_PREPARATION_BUILDER_ADDRESS');

  expect(pod).toStrictEqual({
    unit,
    entry: 'controller-prepare.js',
    namespace: preparationNamespace,
    name: coordinatorName,
    uid: coordinatorUid,
    node_name: 'node-a',
    node_uid: nodeUid,
    pod_pids_limit: 128,
    intent_id: intentId,
    journal: join(stateDirectory, 'children', unit),
    directory: '/var/lib/malm/work/preparation',
  });
});

test('the preparation pod pair uses the requested CPU and memory', async () => {
  await prepare();

  const pods = mock.creates.filter(({ kind }) => kind === 'pod');
  expect(pods).toHaveLength(2);
  for (const { body } of pods) {
    const compute = { cpu: '1750m', memory: '1536Mi' };
    expect(body).toMatchObject({
      spec: { containers: [{ resources: { requests: compute, limits: compute } }] },
    });
  }
});

test('the preparation pod pair shares one ephemeral storage grant', async () => {
  await prepare(8193);

  const pods = mock.creates.filter(({ kind }) => kind === 'pod');
  expect(pods).toHaveLength(2);
  for (const [pod, volumeName, size] of [
    [pods[0], 'buildkit', '4097Mi'],
    [pods[1], 'workspace', '4096Mi'],
  ] as const) {
    const storage = { 'ephemeral-storage': size };
    expect(pod?.body).toMatchObject({
      spec: { containers: [{ resources: { requests: storage, limits: storage } }] },
    });
    expect(pod?.body).toHaveProperty(
      'spec.volumes',
      expect.arrayContaining([{ name: volumeName, emptyDir: { sizeLimit: size } }]),
    );
  }
});

test('both pods receive a positive storage limit for the smallest grant', async () => {
  await prepare(1);

  const pods = mock.creates.filter(({ kind }) => kind === 'pod');
  expect(pods).toHaveLength(2);
  for (const { body } of pods) {
    const storage = { 'ephemeral-storage': '0.5Mi' };
    expect(body).toMatchObject({
      spec: { containers: [{ resources: { requests: storage, limits: storage } }] },
    });
  }
});

test('a failed coordinator create releases the builder by UID', async () => {
  mock.failCoordinator = true;

  await expect(prepare()).rejects.toThrow('coordinator create failed');

  expect(mock.deleteOwned.mock.calls).toStrictEqual([
    [config, builderJournal, 'pod', builderNamespace, builderName, builderUid],
  ]);
});

test('an unconfigured builder namespace refuses before any journal fact or pod', async () => {
  const withoutBuilder = { ...config };
  delete withoutBuilder.CONTROLLER_PREPARATION_BUILDER_NAMESPACE;
  await expect(
    preparePreparationPod(
      withoutBuilder,
      { ...budget, unit, directory: '/var/lib/malm/work/preparation', diskMiB: 8192 },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_BUILDER_NAMESPACE_UNCONFIGURED' });
  expect(mock.saved.size).toBe(0);
  expect(mock.creates).toStrictEqual([]);
});

/**
 * The read-back guard refuses a builder pod that changed after the controller
 * created it, before any `builder.json` fact records its adoption.
 */

test('the builder pod is refused when it holds a secret volume', async () => {
  mock.builderPodPatcher = (pod) => ({
    ...pod,
    spec: {
      ...pod.spec,
      volumes: [...pod.spec.volumes, { name: 'leak', secret: { secretName: 'credentials' } }],
    },
  });

  await expect(prepare()).rejects.toMatchObject({ code: 'PREPARATION_BUILDER_IDENTITY_CHANGED' });
  expect(mock.saved.has(join(builderJournal, 'builder.json'))).toBe(false);
});

test('the builder pod is refused when its container image changed', async () => {
  const otherImage = 'registry.example.test/malm/evil@sha256:' + 'e'.repeat(64);
  mock.builderPodPatcher = (pod) => ({
    ...pod,
    spec: {
      ...pod.spec,
      containers: [{ ...pod.spec.containers[0], image: otherImage }],
    },
  });

  await expect(prepare()).rejects.toMatchObject({ code: 'PREPARATION_BUILDER_IDENTITY_CHANGED' });
  expect(mock.saved.has(join(builderJournal, 'builder.json'))).toBe(false);
});

test('the builder pod is refused when its preparation id label changed', async () => {
  mock.builderPodPatcher = (pod) => ({
    ...pod,
    metadata: {
      ...pod.metadata,
      labels: { ...pod.metadata.labels, 'malm.io/preparation-id': 'e'.repeat(32) },
    },
  });

  await expect(prepare()).rejects.toMatchObject({ code: 'PREPARATION_BUILDER_IDENTITY_CHANGED' });
  expect(mock.saved.has(join(builderJournal, 'builder.json'))).toBe(false);
});
