import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { ControllerComputePlacement, ControllerScope } from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../config.schema.ts';
import type * as Control from '../control.ts';
import type * as State from '../state.ts';
import type * as ComputeAccess from './compute-access.ts';
import { computeName, observeComputePlacement, placeComputeRuntime } from './compute-placement.ts';

type SavedFact = {
  name?: string;
  namespace?: string;
  intent_id?: string;
  image?: string;
  disk_mib?: number;
  artifact_sha256?: string;
  placement?: ControllerComputePlacement;
};

const host = vi.hoisted(
  (): {
    calls: string[][];
    responses: Map<string, () => unknown>;
    facts: { path: string; value: SavedFact }[];
    waits: string[];
    kubectl: Mock<(config: unknown, args: string[]) => Promise<{ stdout: string }>>;
    saveControllerFact: Mock<(path: string, value: SavedFact) => Promise<void>>;
    create: Mock<
      (
        config: unknown,
        journal: string,
        kind: string,
        identity: unknown,
        body: { metadata: object; [key: string]: unknown },
      ) => Promise<string>
    >;
    networkPolicy: Mock<(config: unknown, metadata: { name: string }) => Promise<object>>;
  } => ({
    calls: [],
    responses: new Map(),
    facts: [],
    waits: [],
    kubectl: vi.fn(),
    saveControllerFact: vi.fn(),
    create: vi.fn(),
    networkPolicy: vi.fn(),
  }),
);

vi.mock('../control.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof Control>()),
  controllerKubectl: host.kubectl,
}));
vi.mock('../state.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof State>()),
  saveControllerFact: host.saveControllerFact,
}));
vi.mock('./compute-access.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ComputeAccess>()),
  createComputeResource: host.create,
  computeApiNetworkPolicy: host.networkPolicy,
}));

const artifact = 'a'.repeat(64);
const image = 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64);
const driftedImage = 'registry.example/malm/eval/compute@sha256:' + 'c'.repeat(64);
const namespace = 'malm-rehearsal';
// The controller bounds its state path for Unix sockets, so tmpdir() is too long on macOS.
const stateDirectory = mkdtempSync('/tmp/malm-246-');
const scope: ControllerScope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
};
const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: stateDirectory,
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: artifact,
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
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
const name = computeName(config, scope);
const journal = join(stateDirectory, 'compute', name);
const placementIntent = randomUUID();
const podUid = randomUUID();
const claimUid = randomUUID();
const volumeUid = randomUUID();
const nodeUid = randomUUID();
const serviceAccountUid = randomUUID();
const policyUid = randomUUID();
const volumeName = 'pv-malm-trial-disk';
const nodeName = 'node-compute-a';
const workspaceMount = { name: 'workspace', mountPath: '/var/lib/malm-runtime' };

const podCall = ['-n', namespace, 'get', 'pod', name, '-o', 'json'];
const claimCall = ['-n', namespace, 'get', 'pvc', name, '-o', 'json'];
const volumeCall = ['get', 'pv', volumeName, '-o', 'json'];
const nodeCall = ['get', 'node', nodeName, '-o', 'json'];

type PodOverrides = {
  uid?: string;
  name?: string;
  namespace?: string;
  intent?: string;
  deletionTimestamp?: string;
  image?: string;
  serviceAccountName?: string;
  scheduledNode?: string | null;
  volumeMounts?: { name: string; mountPath: string }[];
  claimName?: string;
};
type ClaimOverrides = { uid?: string; volumeName?: string; phase?: string };
type ClaimRefOverrides = { uid?: string; name?: string; namespace?: string };
type VolumeOverrides = { uid?: string; metadataName?: string; claim?: ClaimRefOverrides };
type NodeOverrides = { name?: string; conditions?: { type: string; status: string }[] };
type Drift = {
  pod?: PodOverrides;
  claim?: ClaimOverrides;
  volume?: VolumeOverrides;
  node?: NodeOverrides;
};

const podFixture = (intent: string, overrides: PodOverrides = {}) => {
  const scheduledNode = overrides.scheduledNode === undefined ? nodeName : overrides.scheduledNode;
  return {
    metadata: {
      name: overrides.name ?? name,
      namespace: overrides.namespace ?? namespace,
      uid: overrides.uid ?? podUid,
      labels: { 'malm.io/runtime-intent': overrides.intent ?? intent },
      ...(overrides.deletionTimestamp ? { deletionTimestamp: overrides.deletionTimestamp } : {}),
    },
    spec: {
      ...(scheduledNode === null ? {} : { nodeName: scheduledNode }),
      automountServiceAccountToken: false,
      serviceAccountName: overrides.serviceAccountName ?? name,
      containers: [
        {
          name: 'runtime',
          image: overrides.image ?? image,
          volumeMounts: overrides.volumeMounts ?? [
            workspaceMount,
            { name: 'scratch', mountPath: '/tmp' },
          ],
        },
      ],
      volumes: [
        { name: 'workspace', persistentVolumeClaim: { claimName: overrides.claimName ?? name } },
        { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
      ],
    },
    status: { containerStatuses: [{ name: 'runtime', ready: true, restartCount: 0 }] },
  };
};
const claimFixture = (intent: string, overrides: ClaimOverrides = {}) => ({
  metadata: {
    name,
    namespace,
    uid: overrides.uid ?? claimUid,
    labels: { 'malm.io/runtime-intent': intent },
  },
  spec: { storageClassName: 'malm-trial-disk', volumeName: overrides.volumeName ?? volumeName },
  status: { phase: overrides.phase ?? 'Bound' },
});
const volumeFixture = (overrides: VolumeOverrides = {}) => ({
  metadata: { name: overrides.metadataName ?? volumeName, uid: overrides.uid ?? volumeUid },
  spec: {
    storageClassName: 'malm-trial-disk',
    persistentVolumeReclaimPolicy: 'Retain',
    claimRef: {
      name: overrides.claim?.name ?? name,
      namespace: overrides.claim?.namespace ?? namespace,
      uid: overrides.claim?.uid ?? claimUid,
    },
  },
});
const nodeFixture = (overrides: NodeOverrides = {}) => ({
  metadata: { name: overrides.name ?? nodeName, uid: nodeUid },
  status: { conditions: overrides.conditions ?? [{ type: 'Ready', status: 'True' }] },
});

const respond = (args: string[], value: () => unknown) => {
  host.responses.set(args.join(' '), value);
};
const servePlacement = (drift: Drift = {}) => {
  respond(podCall, () => podFixture(placementIntent, drift.pod));
  respond(claimCall, () => claimFixture(placementIntent, drift.claim));
  respond(volumeCall, () => volumeFixture(drift.volume));
  respond(nodeCall, () => nodeFixture(drift.node));
};

const expected = { name, namespace, image, intent_id: placementIntent, podUid, claimUid };
const observe = () => observeComputePlacement(config, expected);
const placementWait = vi.fn((pod: string) => {
  host.waits.push(pod);
  return Promise.resolve();
});
const place = (
  diskMiB: number,
  signal = new AbortController().signal,
  waitForPlacement = placementWait,
) => placeComputeRuntime(config, { scope, image, diskMiB }, signal, waitForPlacement);
const journaledIntent = () => host.facts.find(({ path }) => path.endsWith('placement-intent.json'));
const currentIntent = () => {
  const value = journaledIntent()?.value.intent_id;
  if (!value) {
    throw new Error('The placement intent is not journaled yet.');
  }
  return value;
};
const created = (kind: string) => host.create.mock.calls.find(([, , value]) => value === kind);

beforeEach(() => {
  vi.clearAllMocks();
  host.calls = [];
  host.responses.clear();
  host.facts = [];
  host.waits = [];
  host.kubectl.mockImplementation((_config, args) => {
    host.calls.push(args);
    const value = host.responses.get(args.join(' '));
    if (!value) {
      throw new Error('Unexpected kubectl call: ' + args.join(' '));
    }
    return Promise.resolve({ stdout: JSON.stringify(value()) });
  });
  host.saveControllerFact.mockImplementation((path, value) => {
    host.facts.push({ path, value });
    return Promise.resolve();
  });
  host.create.mockImplementation((_config, _journal, kind) => {
    const uid =
      kind === 'pvc'
        ? claimUid
        : kind === 'pod'
          ? podUid
          : kind === 'serviceaccount'
            ? serviceAccountUid
            : policyUid;
    return Promise.resolve(uid);
  });
  host.networkPolicy.mockImplementation((_config, metadata) =>
    Promise.resolve({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata,
      spec: {
        podSelector: { matchLabels: { 'malm.io/runtime-name': name, 'malm-runtime': 'compute' } },
        policyTypes: ['Egress'],
        egress: [],
      },
    }),
  );
});

afterAll(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});

test('a matching pod, claim, volume and ready node yield the exact allocation', async () => {
  servePlacement();

  await expect(observe()).resolves.toStrictEqual({
    name,
    namespace,
    image,
    intent_id: placementIntent,
    placement: {
      pod_uid: podUid,
      claim_uid: claimUid,
      volume_uid: volumeUid,
      volume_name: volumeName,
      node_name: nodeName,
      node_uid: nodeUid,
      artifact_sha256: artifact,
    },
  });
});

test('an unscheduled pod returns null without observing its volume or node', async () => {
  servePlacement({ pod: { scheduledNode: null } });

  await expect(observe()).resolves.toBeNull();
  expect(host.calls.map((args) => args.join(' ')).sort()).toStrictEqual(
    [podCall.join(' '), claimCall.join(' ')].sort(),
  );
});

test.each([
  { label: 'a changed pod UID', drift: { pod: { uid: randomUUID() } } },
  { label: 'a changed claim UID', drift: { claim: { uid: randomUUID() } } },
])('$label refuses the placement', async ({ drift }) => {
  servePlacement(drift);

  await expect(observe()).rejects.toThrow('Compute pod or retained claim UID changed.');
});

test.each<{ label: string; pod: PodOverrides }>([
  { label: 'an intent label that is not ours', pod: { intent: randomUUID() } },
  { label: 'a pending deletion', pod: { deletionTimestamp: '2026-01-01T00:00:00Z' } },
  { label: 'a different name', pod: { name: name + '-other' } },
  { label: 'a different namespace', pod: { namespace: 'malm-other' } },
])('ownership refuses a pod with $label', async ({ pod }) => {
  servePlacement({ pod });

  await expect(observe()).rejects.toThrow(
    'Compute resource differs from its original placement intent.',
  );
});

test.each<Drift & { label: string }>([
  { label: 'a different image', pod: { image: driftedImage } },
  { label: 'a different service account', pod: { serviceAccountName: 'runtime-other' } },
  { label: 'a different retained claim UID', volume: { claim: { uid: randomUUID() } } },
  { label: 'a different retained claim name', volume: { claim: { name: 'runtime-other' } } },
  { label: 'a different retained claim namespace', volume: { claim: { namespace: 'malm-other' } } },
  { label: 'a node that is not ready', node: { conditions: [{ type: 'Ready', status: 'False' }] } },
  { label: 'a different node', node: { name: 'node-compute-b' } },
  {
    label: 'a missing runtime mount',
    pod: { volumeMounts: [{ name: 'scratch', mountPath: '/tmp' }] },
  },
  { label: 'a runtime mount bound to another claim', pod: { claimName: 'runtime-other' } },
])('$label refuses the placement', async (drift) => {
  servePlacement(drift);

  await expect(observe()).rejects.toThrow(
    'Compute image, retained volume, or node differs from its intended placement.',
  );
});

test('a retained volume under another name refuses the placement', async () => {
  servePlacement({ volume: { metadataName: 'pv-malm-trial-disk-other' } });

  await expect(observe()).rejects.toThrow(
    'Compute image, retained volume, or node differs from its intended placement.',
  );
});

test('a claim that is not bound yet returns null without observing its volume or node', async () => {
  servePlacement({ claim: { phase: 'Pending' } });

  await expect(observe()).resolves.toBeNull();
  expect(host.calls.map((args) => args.join(' ')).sort()).toStrictEqual(
    [podCall.join(' '), claimCall.join(' ')].sort(),
  );
});

test.each([0, 1.5, Number.NaN])(
  'a %s MiB workspace is refused before any create or journal write',
  async (diskMiB) => {
    await expect(place(diskMiB)).rejects.toThrow(
      'Compute placement requires a bounded workspace size.',
    );

    expect(host.create).not.toHaveBeenCalled();
    expect(host.saveControllerFact).not.toHaveBeenCalled();
    expect(host.kubectl).not.toHaveBeenCalled();
  },
);

test('a tag-only image is refused before any create or journal write', async () => {
  await expect(
    placeComputeRuntime(
      config,
      { scope, image: 'registry.example/malm/eval/compute:latest', diskMiB: 512 },
      new AbortController().signal,
      placementWait,
    ),
  ).rejects.toMatchObject({
    issues: [
      {
        code: 'invalid_format',
        format: 'regex',
        pattern: '/^[^\\s@]+@sha256:[a-f0-9]{64}$/',
        message: 'Invalid string: must match pattern /^[^\\s@]+@sha256:[a-f0-9]{64}$/',
      },
    ],
  });

  expect(host.create).not.toHaveBeenCalled();
  expect(host.saveControllerFact).not.toHaveBeenCalled();
  expect(host.kubectl).not.toHaveBeenCalled();
});

test('placement journals its intent first and creates each resource once with its exact body', async () => {
  let scheduled = false;
  const waitForPlacement = vi.fn((pod: string) => {
    host.waits.push(pod);
    scheduled = true;
    return Promise.resolve();
  });
  respond(podCall, () =>
    podFixture(currentIntent(), { scheduledNode: scheduled ? nodeName : null }),
  );
  respond(claimCall, () => claimFixture(currentIntent()));
  respond(volumeCall, () => volumeFixture());
  respond(nodeCall, () => nodeFixture());

  const allocation = await place(512, new AbortController().signal, waitForPlacement);
  const intentId = currentIntent();
  const labels = {
    'malm.io/runtime-intent': intentId,
    'malm.io/runtime-name': name,
    'malm-runtime': 'compute',
  };
  const metadata = { namespace, name, labels };
  const ownedMetadata = {
    ...metadata,
    ownerReferences: [{ apiVersion: 'v1', kind: 'PersistentVolumeClaim', name, uid: claimUid }],
  };

  expect(host.create.mock.calls.map(([, , kind]) => kind)).toStrictEqual([
    'pvc',
    'serviceaccount',
    'networkpolicy',
    'pod',
  ]);
  expect(created('pvc')?.[4]).toStrictEqual({
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata,
    spec: {
      storageClassName: 'malm-trial-disk',
      accessModes: ['ReadWriteOnce'],
      resources: { requests: { storage: '512Mi' } },
    },
  });
  expect(created('serviceaccount')?.[4]).toStrictEqual({
    apiVersion: 'v1',
    kind: 'ServiceAccount',
    metadata: ownedMetadata,
    automountServiceAccountToken: false,
  });
  expect(created('networkpolicy')?.[4]).toStrictEqual({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: ownedMetadata,
    spec: {
      podSelector: { matchLabels: { 'malm.io/runtime-name': name, 'malm-runtime': 'compute' } },
      policyTypes: ['Egress'],
      egress: [],
    },
  });
  expect(created('pod')?.[4]).toStrictEqual({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata,
    spec: {
      nodeSelector: { 'malm.io/compute': 'true', 'malm.io/trial-profile': 'split-v1' },
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      serviceAccountName: name,
      enableServiceLinks: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 2000,
        runAsGroup: 2000,
        fsGroup: 2000,
        fsGroupChangePolicy: 'OnRootMismatch',
        seccompProfile: { type: 'RuntimeDefault' },
      },
      containers: [
        {
          name: 'runtime',
          image,
          command: ['/usr/bin/tini', '-g', '--', '/usr/bin/sleep', 'infinity'],
          resources: {
            requests: { cpu: '500m', memory: '768Mi' },
            limits: { cpu: '500m', memory: '768Mi' },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
          },
          env: [
            {
              name: 'MALM_RUNTIME_POD_UID',
              valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } },
            },
            {
              name: 'MALM_RUNTIME_NODE_NAME',
              valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } },
            },
            {
              name: 'MALM_RUNTIME_NAMESPACE',
              valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } },
            },
          ],
          volumeMounts: [
            { name: 'workspace', mountPath: '/var/lib/malm-runtime' },
            { name: 'scratch', mountPath: '/tmp' },
            {
              name: 'api-access',
              mountPath: '/var/run/secrets/kubernetes.io/serviceaccount',
              readOnly: true,
            },
          ],
        },
      ],
      volumes: [
        { name: 'workspace', persistentVolumeClaim: { claimName: name } },
        { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
        {
          name: 'api-access',
          projected: {
            defaultMode: 0o440,
            sources: [
              { serviceAccountToken: { path: 'token', expirationSeconds: 600 } },
              {
                configMap: {
                  name: 'kube-root-ca.crt',
                  items: [{ key: 'ca.crt', path: 'ca.crt' }],
                },
              },
            ],
          },
        },
      ],
    },
  });
  expect(host.saveControllerFact.mock.invocationCallOrder[0]).toBeLessThan(
    Math.min(...host.create.mock.invocationCallOrder),
  );
  expect(host.facts.map(({ path }) => path)).toStrictEqual([
    join(journal, 'placement-intent.json'),
    join(journal, 'placement.json'),
  ]);
  expect(journaledIntent()?.value).toStrictEqual({
    namespace,
    name,
    intent_id: intentId,
    scope,
    image,
    disk_mib: 512,
    artifact_sha256: artifact,
  });
  expect(waitForPlacement).toHaveBeenCalledTimes(1);
  expect(host.waits).toStrictEqual([name]);
  expect(allocation).toStrictEqual({
    name,
    namespace,
    image,
    intent_id: intentId,
    placement: {
      pod_uid: podUid,
      claim_uid: claimUid,
      volume_uid: volumeUid,
      volume_name: volumeName,
      node_name: nodeName,
      node_uid: nodeUid,
      artifact_sha256: artifact,
    },
  });
  expect(host.facts[1]?.value).toStrictEqual(allocation);
});

test('an aborted signal rejects with its reason before any create or journal write', async () => {
  const controller = new AbortController();
  const reason = new Error('fixture abort');
  controller.abort(reason);

  await expect(place(512, controller.signal)).rejects.toBe(reason);

  expect(host.create).not.toHaveBeenCalled();
  expect(host.saveControllerFact).not.toHaveBeenCalled();
});

test('an abort during the placement wait rejects with its reason and never writes the placement', async () => {
  const controller = new AbortController();
  const reason = new Error('fixture abort');
  respond(podCall, () => podFixture(currentIntent(), { scheduledNode: null }));
  respond(claimCall, () => claimFixture(currentIntent()));
  const waitForPlacement = vi.fn((pod: string) => {
    host.waits.push(pod);
    controller.abort(reason);
    return Promise.resolve();
  });

  await expect(place(512, controller.signal, waitForPlacement)).rejects.toBe(reason);

  expect(waitForPlacement).toHaveBeenCalledTimes(1);
  expect(host.facts.map(({ path }) => path)).not.toContain(join(journal, 'placement.json'));
});

test('a failed create propagates and never writes the placement', async () => {
  const failure = new Error('fixture create failure');
  host.create.mockImplementation((_config, _journal, kind) =>
    kind === 'pod' ? Promise.reject(failure) : Promise.resolve(claimUid),
  );

  await expect(place(512)).rejects.toBe(failure);

  expect(created('pod')).toBeDefined();
  expect(host.facts.map(({ path }) => path)).not.toContain(join(journal, 'placement.json'));
  expect(placementWait).not.toHaveBeenCalled();
});
