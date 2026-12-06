import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { randomUUID } from 'node:crypto';
import { executionControllerConfigSchema } from '../config.schema.ts';
import { childName } from './child.schema.ts';
import { childAccessObjects } from './child-access.ts';
import { computeResourceRequestSchema } from './compute.schema.ts';
import {
  childEntryPids,
  childEntryProfile,
  childHostProof,
  childNetworkPolicy,
  childPodSpec,
  prepareChildPod,
  stopChildPod,
  verifyChildNodePids,
} from './child-pod.ts';
import type * as Control from '../control.ts';

const host = vi.hoisted(
  (): {
    facts: Map<string, unknown>;
    kubectl: Mock<(config: unknown, args: string[]) => Promise<{ stdout: string }>>;
    control: Mock<(config: unknown, request: object) => Promise<unknown>>;
    create: Mock<
      (
        config: unknown,
        journal: string,
        kind: 'pod' | 'networkpolicy' | 'serviceaccount' | 'role' | 'rolebinding',
        identity: object,
        body: { metadata: object; [key: string]: unknown },
      ) => Promise<string>
    >;
    mkdir: Mock<(...args: unknown[]) => Promise<void>>;
    readdir: Mock<(...args: unknown[]) => Promise<unknown[]>>;
    rename: Mock<(...args: unknown[]) => Promise<void>>;
  } => ({
    facts: new Map(),
    kubectl: vi.fn(),
    control: vi.fn(),
    create: vi.fn(),
    mkdir: vi.fn(),
    readdir: vi.fn(),
    rename: vi.fn(),
  }),
);

vi.mock('../control.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof Control>()),
  controllerKubectl: host.kubectl,
  kubernetesControl: host.control,
}));
vi.mock('../state.ts', () => ({
  optionalControllerFact: vi.fn((path: string) => Promise.resolve(host.facts.get(path) ?? null)),
  saveControllerFact: vi.fn((path: string, value: unknown) => {
    host.facts.set(path, value);
    return Promise.resolve();
  }),
}));
vi.mock('./compute-access.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, createComputeResource: host.create };
});
vi.mock('node:fs/promises', () => ({
  mkdir: host.mkdir,
  readdir: host.readdir,
  rename: host.rename,
}));

const artifact = 'a'.repeat(64);
const image = 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64);
const namespace = 'malm-rehearsal';
const unit = 'malm-report-' + 'c'.repeat(32);
const directory = '/var/lib/malm-controller/reports/' + 'c'.repeat(32) + '/runtime';
const policyUid = randomUUID();
const podUid = randomUUID();
const nodeUid = randomUUID();
const intentId = randomUUID();
const accessUids = {
  serviceaccount: randomUUID(),
  role: randomUUID(),
  rolebinding: randomUUID(),
  clusterrole: randomUUID(),
  clusterrolebinding: randomUUID(),
};
const reviewer = 'trial-' + 'e'.repeat(32);
const reviewerNode = 'node-reviewer';
let reviewerName = reviewer;
const now = '2026-11-26T10:00:00.000Z';
const config = executionControllerConfigSchema.parse({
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
const name = childName(unit);
const journal = join('/var/lib/malm-controller', 'children', unit);

/** The same sealed compute setup as a local install (`malm server up`) renders. */
const localInstallConfig = () =>
  executionControllerConfigSchema.parse({
    CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
    CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
    CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
    CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
    CONTROLLER_RUNTIME_SHA256: artifact,
    CONTROLLER_COMPUTE_IMAGE: image,
    CONTROLLER_REGISTRY_ENDPOINT: 'https://registry.example',
    CONTROLLER_REGISTRY_CA_FILE: '/private/registry-ca.crt',
    CONTROLLER_REGISTRY_CERT_FILE: '/private/registry.crt',
    CONTROLLER_REGISTRY_KEY_FILE: '/private/registry.key',
    CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443"]',
    CONTROLLER_PYTHON: '/usr/bin/python3',
    CONTROLLER_CHILD_TOKEN_FILE: '/private/child-token',
    CONTROLLER_CHILD_HOME: '/private/home',
    CONTROLLER_LOCAL_INSTALL: '1',
    CONTROLLER_TRIAL_APPARMOR: 'local-unavailable',
    CONTROLLER_NAMESPACE: 'malm-local-trials',
    CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
    CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
    CONTROLLER_PROTECTED_ADDRESSES: '["10.68.0.2"]',
    CONTROLLER_ADMISSION_ENABLED: '0',
    S3_ENDPOINT: 'http://127.0.0.1:8333',
    S3_REGION: 'test',
    S3_BUCKET: 'test',
    S3_ACCESS_KEY_ID: 'fixture-access-key',
    S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
  });

const labels = {
  'malm.io/runtime-intent': intentId,
  'malm.io/runtime-name': name,
  'malm-runtime': 'child',
};
const policy = {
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
const observedPod = (overrides: Record<string, unknown> = {}) => ({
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
      { name: 'workspace', emptyDir: { sizeLimit: '144Mi' } },
      { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
    ],
  },
  status: {
    phase: 'Running',
    containerStatuses: [{ name: 'runtime', ready: true, restartCount: 0 }],
  },
  ...overrides,
});
const node = {
  metadata: { name: 'node-a', uid: nodeUid },
  status: { conditions: [{ type: 'Ready', status: 'True' }] },
};

const kubectl = (stdout: unknown) => Promise.resolve({ stdout: JSON.stringify(stdout) });
const currentPodLabels = () => {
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
const currentPolicy = () => ({
  ...policy,
  metadata: { ...policy.metadata, labels: currentPodLabels() },
});
const currentIntent = () => currentPodLabels()['malm.io/runtime-intent'];
const observedAccess = (line: string) => {
  const kind = line.includes('get clusterrolebinding')
    ? 'clusterrolebinding'
    : line.includes('get clusterrole')
      ? 'clusterrole'
      : line.includes('get serviceaccount')
        ? 'serviceaccount'
        : line.includes('get rolebinding')
          ? 'rolebinding'
          : /\bget role\b/u.test(line)
            ? 'role'
            : undefined;
  if (!kind) {
    return null;
  }
  const intent = currentIntent();
  const objects = childAccessObjects({
    namespace,
    name,
    intent,
    reviewer: reviewerName,
    node: reviewerNode,
  });
  const cluster = kind === 'clusterrole' || kind === 'clusterrolebinding';
  const metadata = {
    ...(cluster ? {} : { namespace }),
    name,
    uid: accessUids[kind],
    labels: { ...labels, 'malm.io/runtime-intent': intent },
  };
  return kind === 'serviceaccount'
    ? { ...objects.serviceaccount, metadata }
    : kind === 'role'
      ? { ...objects.role, metadata }
      : kind === 'rolebinding'
        ? { ...objects.rolebinding, metadata }
        : kind === 'clusterrole'
          ? { ...objects.clusterrole, metadata }
          : { ...objects.clusterrolebinding, metadata };
};
const requestIdentity = (request: object) => {
  if ('identity' in request && typeof request.identity === 'object' && request.identity !== null) {
    return request.identity;
  }
  throw new Error('Child stop request requires its identity.');
};

const prepare = (signal = new AbortController().signal) =>
  prepareChildPod(config, { unit, entry: 'controller-report.js', directory, diskMiB: 128 }, signal);

const prepareIntent = (intent: string) => ({
  protocol: 'controller_child_pod_v1',
  unit,
  entry: 'controller-report.js',
  namespace,
  name,
  intent_id: intent,
  image,
  disk_mib: 128,
  artifact_sha256: artifact,
});

const childStopProof = (prepared: Awaited<ReturnType<typeof prepare>>) => ({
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

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
  host.facts.clear();
  reviewerName = reviewer;
  host.mkdir.mockResolvedValue(undefined);
  host.readdir.mockResolvedValue([
    { name: 'intent.json', isDirectory: () => false },
    { name: 'pod-created.json', isDirectory: () => false },
    { name: 'pod-stopped.json', isDirectory: () => false },
  ]);
  host.rename.mockResolvedValue(undefined);
  host.create.mockImplementation((_config, journal, kind, _identity, body) => {
    const uid = kind === 'networkpolicy' ? policyUid : kind === 'pod' ? podUid : accessUids[kind];
    host.facts.set(join(journal, kind + '-requested.json'), {
      ...body,
      metadata: {
        ...body.metadata,
        annotations: { 'malm.io/runtime-create': randomUUID() },
      },
    });
    host.facts.set(join(journal, kind + '-created.json'), {
      namespace,
      name,
      intent_id: intentId,
      uid,
    });
    return Promise.resolve(uid);
  });
  host.kubectl.mockImplementation((_config, args) => {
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
  });
  host.control.mockImplementation((_config, request) => {
    const identity = requestIdentity(request);
    return Promise.resolve({
      identity,
      node_runtime_absent: true,
      policy_absent: true,
      observed_at: now,
    });
  });
});

afterEach(() => {
  vi.useRealTimers();
});

test('the child pod spec keeps exact limits, no token and the 192-pid pool', () => {
  expect(childPodSpec({ image, directory, diskMiB: 128 })).toStrictEqual({
    nodeSelector: { 'malm.io/child-pids': '192' },
    tolerations: [
      { key: 'malm.io/child-pids', operator: 'Equal', value: '192', effect: 'NoSchedule' },
    ],
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    serviceAccountName: 'default',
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
          { name: 'MALM_CHILD_POD', value: '1' },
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
          { name: 'MALM_HOME', value: directory },
          { name: 'HOME', value: directory },
          { name: 'PATH', value: '/usr/local/bin:/usr/bin:/bin' },
        ],
        volumeMounts: [
          { name: 'workspace', mountPath: directory },
          { name: 'scratch', mountPath: '/tmp' },
        ],
      },
    ],
    volumes: [
      { name: 'workspace', emptyDir: { sizeLimit: '144Mi' } },
      { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
    ],
  });
});

test('the inspector pod keeps its own 256 MiB profile and 128-pid pool', () => {
  expect(childPodSpec({ image, directory, diskMiB: 16, profile: 'inspector' })).toStrictEqual({
    nodeSelector: { 'malm.io/child-pids': '128' },
    tolerations: [
      { key: 'malm.io/child-pids', operator: 'Equal', value: '128', effect: 'NoSchedule' },
    ],
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    serviceAccountName: 'default',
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
          requests: { cpu: '500m', memory: '256Mi' },
          limits: { cpu: '500m', memory: '256Mi' },
        },
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ['ALL'] },
        },
        env: [
          { name: 'MALM_CHILD_POD', value: '1' },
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
          { name: 'MALM_HOME', value: directory },
          { name: 'HOME', value: directory },
          { name: 'PATH', value: '/usr/local/bin:/usr/bin:/bin' },
        ],
        volumeMounts: [
          { name: 'workspace', mountPath: directory },
          { name: 'scratch', mountPath: '/tmp' },
        ],
      },
    ],
    volumes: [
      { name: 'workspace', emptyDir: { sizeLimit: '32Mi' } },
      { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
    ],
  });
});

test('the child network policy denies all traffic to exactly one pod', () => {
  expect(childNetworkPolicy({ namespace, name, intent: intentId })).toStrictEqual({
    ...policy,
    metadata: { name, namespace, labels },
  });
});

test('the inspector policy allows only its pinned IPv4 on TCP 443', () => {
  const address = '93.184.216.34';
  expect(
    childNetworkPolicy({ namespace, name, intent: intentId, profile: 'inspector', address }),
  ).toStrictEqual({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name, namespace, labels },
    spec: {
      podSelector: { matchLabels: { 'malm.io/runtime-name': name, 'malm-runtime': 'child' } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [
        {
          to: [{ ipBlock: { cidr: address + '/32' } }],
          ports: [{ protocol: 'TCP', port: 443 }],
        },
      ],
    },
  });
});

test('the inspector policy refuses a non-IPv4 destination', () => {
  expect(() =>
    childNetworkPolicy({
      namespace,
      name,
      intent: intentId,
      profile: 'inspector',
      address: 'api.linear.app',
    }),
  ).toThrow('Child inspector policy requires its pinned IPv4 destination.');
});

test('analysis, recovering and report kinds share the offline spec; the inspector does not', () => {
  expect(childPodSpec({ image, directory, diskMiB: 384 })).toStrictEqual(
    childPodSpec({
      image,
      directory,
      diskMiB: 384,
      profile: childEntryProfile('controller-analysis-prepare.js'),
    }),
  );
  expect(childEntryProfile('controller-analysis-prepare.js')).toBe('offline');
  expect(childEntryProfile('controller-grade.js')).toBe('offline');
  expect(childEntryProfile('controller-judge.js')).toBe('online');
  expect(childEntryProfile('controller-judge.js', true)).toBe('offline');
  expect(childEntryProfile('controller-analysis.js')).toBe('online');
  expect(childEntryProfile('controller-analysis.js', true)).toBe('offline');
  expect(childEntryProfile('linear-inspector.js')).toBe('inspector');
  expect(childEntryPids('controller-analysis-prepare.js')).toBe(192);
  expect(childEntryPids('controller-analysis.js')).toBe(192);
  expect(childEntryPids('controller-judge.js')).toBe(192);
  expect(childEntryPids('linear-inspector.js')).toBe(128);
});

test('the online child pod holds one projected token from its own ServiceAccount', () => {
  const spec = childPodSpec({
    image,
    name,
    directory,
    diskMiB: 128,
    profile: 'online',
  });
  expect(spec).toStrictEqual({
    nodeSelector: { 'malm.io/child-pids': '192' },
    tolerations: [
      { key: 'malm.io/child-pids', operator: 'Equal', value: '192', effect: 'NoSchedule' },
    ],
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    serviceAccountName: name,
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
          { name: 'MALM_CHILD_POD', value: '1' },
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
          { name: 'MALM_HOME', value: directory },
          { name: 'HOME', value: directory },
          { name: 'PATH', value: '/usr/local/bin:/usr/bin:/bin' },
        ],
        volumeMounts: [
          { name: 'workspace', mountPath: directory },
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
      { name: 'workspace', emptyDir: { sizeLimit: '144Mi' } },
      { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
      {
        name: 'api-access',
        projected: {
          defaultMode: 0o440,
          sources: [
            { serviceAccountToken: { path: 'token', expirationSeconds: 3600 } },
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
  });
});

test('no child pod carries the controller or shared child credential', () => {
  const specs = [
    childPodSpec({ image, directory, diskMiB: 128 }),
    childPodSpec({ image, directory, diskMiB: 16, profile: 'inspector' }),
    childPodSpec({ image, name, directory, diskMiB: 128, profile: 'online' }),
  ];
  const shared = [
    '/private/child-kubeconfig',
    '/var/lib/malm-controller/kubeconfig/child.kubeconfig',
    '/var/run/secrets/malm-child/token',
    config.CONTROLLER_CHILD_KUBECONFIG,
    config.CONTROLLER_KUBECONFIG,
  ].filter((value): value is string => Boolean(value));
  for (const spec of specs) {
    const encoded = JSON.stringify(spec);
    for (const value of shared) {
      expect(encoded).not.toContain(value);
    }
    expect(encoded).not.toContain('hostPath');
    expect(encoded).not.toContain('KUBECONFIG');
    expect(encoded).not.toContain('"CONTROLLER_');
    for (const volume of spec.volumes) {
      // Only a size-bounded workspace, scratch, or the child's own projected token.
      expect('emptyDir' in volume || 'projected' in volume).toBe(true);
      if ('projected' in volume) {
        expect(JSON.stringify(volume.projected.sources)).toContain('serviceAccountToken');
      }
    }
    const container = spec.containers[0];
    expect(container).toBeDefined();
    for (const entry of container?.env ?? []) {
      expect(entry.name.startsWith('CONTROLLER_')).toBe(false);
    }
  }
});

test('only the online child pod carries a projected child token', () => {
  const offline = childPodSpec({ image, name, directory, diskMiB: 128, profile: 'offline' });
  const inspector = childPodSpec({ image, name, directory, diskMiB: 128, profile: 'inspector' });
  const online = childPodSpec({ image, name, directory, diskMiB: 128, profile: 'online' });

  for (const spec of [offline, inspector]) {
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(spec.serviceAccountName).toBe('default');
    expect(spec.volumes.some((volume) => 'projected' in volume)).toBe(false);
    expect(JSON.stringify(spec)).not.toContain('serviceAccountToken');
  }
  expect(online.automountServiceAccountToken).toBe(false);
  expect(online.serviceAccountName).toBe(name);
  const projected = online.volumes.filter((volume) => 'projected' in volume);
  expect(projected).toHaveLength(1);
  expect(projected[0]).toStrictEqual({
    name: 'api-access',
    projected: {
      defaultMode: 0o440,
      sources: [
        { serviceAccountToken: { path: 'token', expirationSeconds: 3600 } },
        {
          configMap: {
            name: 'kube-root-ca.crt',
            items: [{ key: 'ca.crt', path: 'ca.crt' }],
          },
        },
      ],
    },
  });
  // The token projection appears on exactly one child profile, in one volume.
  expect(JSON.stringify(online)).not.toContain('CONTROLLER_');
});

test('the child lifecycle journal records the node policy and stop proof', async () => {
  const prepared = await prepare();

  const { intent_id, ...rest } = prepared;
  expect(rest).toStrictEqual({
    unit,
    entry: 'controller-report.js',
    namespace,
    name,
    uid: podUid,
    node_name: 'node-a',
    node_uid: nodeUid,
    policy_uid: policyUid,
    pod_pids_limit: 192,
    journal,
    directory,
  });
  expect(intent_id).toMatch(/^[0-9a-f-]{36}$/u);
  expect(host.facts.get(join(journal, 'node-pids.json'))).toStrictEqual({
    node_name: 'node-a',
    node_uid: nodeUid,
    pod_pids_limit: 192,
  });
});

test('a pod or policy UID change is rejected before execution', async () => {
  const drifted = observedPod({
    metadata: { name, namespace, uid: randomUUID(), labels: currentPodLabels() },
  });
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    return line.includes('get pod') ? kubectl(drifted) : kubectl(currentPolicy());
  });

  await expect(prepare()).rejects.toThrow('Child pod differs from its original placement intent');
});

test('a pod missing the admitted image or pid pool is rejected', async () => {
  const drifted = observedPod({
    spec: {
      ...observedPod().spec,
      nodeSelector: {},
    },
  });
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    return line.includes('get pod') ? kubectl(drifted) : kubectl(currentPolicy());
  });

  await expect(prepare()).rejects.toThrow('Child pod differs from its original placement intent');
});

/** Serve one drifted observation for the pod; everything else stays admitted. */
const observeDriftedPod = (drift: (pod: ReturnType<typeof observedPod>) => unknown) => {
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    if (line.includes('get pod')) {
      return kubectl(drift(observedPod()));
    }
    return kubectl(currentPolicy());
  });
};

test('a local install accepts the default ServiceAccount the API server records', async () => {
  const local = localInstallConfig();
  const localNamespace = local.CONTROLLER_NAMESPACE;
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('proxy/configz')) {
      return kubectl({ kubeletconfig: { podPidsLimit: 192 } });
    }
    if (line.includes('get node')) {
      return kubectl(node);
    }
    if (line.includes('get pod')) {
      return kubectl(
        observedPod({
          metadata: { name, namespace: localNamespace, uid: podUid, labels: currentPodLabels() },
        }),
      );
    }
    if (line.includes('get networkpolicy')) {
      return kubectl({
        ...currentPolicy(),
        metadata: { ...currentPolicy().metadata, namespace: localNamespace },
      });
    }
    return Promise.resolve({ stdout: '' });
  });

  await expect(
    prepareChildPod(
      local,
      { unit, entry: 'controller-report.js', directory, diskMiB: 128 },
      new AbortController().signal,
    ),
  ).resolves.toMatchObject({ namespace: localNamespace, name, uid: podUid });
});

test('another ServiceAccount on an offline child is rejected by field name', async () => {
  observeDriftedPod((pod) => ({
    ...pod,
    spec: { ...pod.spec, serviceAccountName: 'malm-runtime' },
  }));

  await expect(prepare()).rejects.toThrow(
    'Child pod differs from its original placement intent at: spec.serviceAccountName.',
  );
});

test('a projected token on an offline child is rejected by field name', async () => {
  observeDriftedPod((pod) => ({
    ...pod,
    spec: {
      ...pod.spec,
      volumes: [
        ...pod.spec.volumes,
        { name: 'api-access', projected: { defaultMode: 0o440, sources: [] } },
      ],
    },
  }));

  await expect(prepare()).rejects.toThrow(
    'Child pod differs from its original placement intent at: spec.volumes, spec.volumes.api-access.',
  );
});

test('a service-account mount on an offline child is rejected by field name', async () => {
  observeDriftedPod((pod) => {
    const container = pod.spec.containers[0];
    if (!container) {
      throw new Error('The fixture pod requires its runtime container.');
    }
    return {
      ...pod,
      spec: {
        ...pod.spec,
        containers: [
          {
            ...container,
            volumeMounts: [
              ...container.volumeMounts,
              {
                name: 'api-access',
                mountPath: '/var/run/secrets/kubernetes.io/serviceaccount',
              },
            ],
          },
        ],
      },
    };
  });

  await expect(prepare()).rejects.toThrow('spec.containers[0].volumeMounts');
});

test('a policy whose observed UID changes is rejected', async () => {
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    if (line.includes('proxy/configz')) {
      return kubectl({ kubeletconfig: { podPidsLimit: 192 } });
    }
    if (line.includes('get networkpolicy')) {
      return kubectl({
        ...currentPolicy(),
        metadata: { ...currentPolicy().metadata, uid: randomUUID() },
      });
    }
    return kubectl(observedPod());
  });

  await expect(prepare()).rejects.toThrow('Child network policy UID changed');
});

test.each([192, '192'])('the node configz accepts exactly %s pids', async (value) => {
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({ kubeletconfig: { podPidsLimit: value } }),
  });

  await expect(
    verifyChildNodePids(config, { name: 'node-a', uid: nodeUid }, journal),
  ).resolves.toStrictEqual({
    node_name: 'node-a',
    node_uid: nodeUid,
    pod_pids_limit: 192,
  });
});

test.each(['max', 191, 0, undefined])('the node configz refuses %s pids', async (value) => {
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({ kubeletconfig: { podPidsLimit: value } }),
  });

  await expect(
    verifyChildNodePids(config, { name: 'node-a', uid: nodeUid }, journal),
  ).rejects.toThrow('pod-max-pids=192');
  const refused = [...host.facts.entries()].find(([path]) =>
    path.startsWith(join(journal, 'node-pids-refused-')),
  );
  expect(refused?.[1]).toStrictEqual({
    node_name: 'node-a',
    observed_pod_pids_limit: value ?? null,
    observed_at: now,
  });
});

test.each([128, '128'])('the inspector node configz accepts exactly %s pids', async (value) => {
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({ kubeletconfig: { podPidsLimit: value } }),
  });

  await expect(
    verifyChildNodePids(config, { name: 'node-a', uid: nodeUid }, journal, 128),
  ).resolves.toStrictEqual({
    node_name: 'node-a',
    node_uid: nodeUid,
    pod_pids_limit: 128,
  });
});

test('the configz limit is per kind: 128 refuses 192 and 192 refuses 128', async () => {
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({ kubeletconfig: { podPidsLimit: 192 } }),
  });
  await expect(
    verifyChildNodePids(config, { name: 'node-a', uid: nodeUid }, journal, 128),
  ).rejects.toThrow('pod-max-pids=128');

  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({ kubeletconfig: { podPidsLimit: 128 } }),
  });
  await expect(
    verifyChildNodePids(config, { name: 'node-a', uid: nodeUid }, journal, 192),
  ).rejects.toThrow('pod-max-pids=192');
});

test('a node that refuses the pid limit never receives the invocation', async () => {
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('proxy/configz')) {
      return kubectl({ kubeletconfig: { podPidsLimit: 191 } });
    }
    if (line.includes('get node')) {
      return kubectl(node);
    }
    if (line.includes('get pod')) {
      return kubectl(observedPod());
    }
    return kubectl(currentPolicy());
  });

  await expect(prepare()).rejects.toThrow('pod-max-pids=192');
  expect(host.control).toHaveBeenCalledWith(
    config,
    expect.objectContaining({
      protocol: 'controller_child_v1',
      operation: 'stop',
      identity: {
        namespace,
        name,
        uid: podUid,
        node_name: 'node-a',
        node_uid: nodeUid,
        policy_uid: policyUid,
        pod_pids_limit: 192,
      },
    }),
  );
});

test('the stop proof deletes the policy and records it absent', async () => {
  const prepared = await prepare();

  await expect(stopChildPod(config, prepared)).resolves.toStrictEqual({
    identity: {
      namespace,
      name,
      uid: podUid,
      node_name: 'node-a',
      node_uid: nodeUid,
      policy_uid: policyUid,
      pod_pids_limit: 192,
    },
    node_runtime_absent: true,
    policy_absent: true,
    observed_at: now,
  });
  expect(host.facts.get(join(journal, 'pod-stopped.json'))).toStrictEqual({
    identity: {
      namespace,
      name,
      uid: podUid,
      node_name: 'node-a',
      node_uid: nodeUid,
      policy_uid: policyUid,
      pod_pids_limit: 192,
    },
    node_runtime_absent: true,
    policy_absent: true,
    observed_at: now,
  });
  expect(host.facts.get(join(journal, 'workspace-released.json'))).toBeUndefined();
});

test('an unconfirmed stop retains the journal without a stop proof', async () => {
  host.control.mockRejectedValue(new Error('Runtime stop is unconfirmed.'));
  const prepared = await prepare();

  await expect(stopChildPod(config, prepared)).rejects.toThrow('Runtime stop is unconfirmed.');
  expect(host.facts.get(join(journal, 'pod-stopped.json'))).toBeUndefined();
});

test('a missing journal proves the deterministic pod and policy absent', async () => {
  host.kubectl.mockResolvedValue({ stdout: '' });

  await expect(childHostProof(config, unit)).resolves.toStrictEqual({
    kind: 'pod',
    protocol: 'controller_child_pod_v1',
    unit,
    pods: [],
    node_runtime_absent: true,
    workspace_absent: true,
    observed_at: now,
  });
});

test('an unjournaled pod is rejected instead of adopted, naming its journal', async () => {
  host.kubectl.mockImplementation((_config, args) =>
    args.join(' ').includes('get pod') ? kubectl(observedPod()) : Promise.resolve({ stdout: '' }),
  );

  await expect(childHostProof(config, unit)).rejects.toThrow(
    /Child pod, policy or access remains without its original journal\. Journal: \/var\/lib\/malm-controller\/children\/malm-report-.*Operator action:/u,
  );
});

test('a recorded stop proof is reused without a second stop', async () => {
  const prepared = await prepare();
  host.facts.set(join(prepared.journal, 'pod-stopped.json'), childStopProof(prepared));

  const proof = await childHostProof(config, unit);
  expect(proof.pods).toStrictEqual([
    {
      namespace,
      name,
      uid: podUid,
      node_name: 'node-a',
      node_uid: nodeUid,
      policy_uid: policyUid,
      pod_pids_limit: 192,
    },
  ]);
  expect(host.control).not.toHaveBeenCalled();
});

test('recovery deletes a policy whose pod was never created', async () => {
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  host.facts.set(join(journal, 'networkpolicy-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: policyUid,
  });
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('delete')) {
      host.facts.set(join(journal, 'networkpolicy-created.json'), undefined);
      return Promise.resolve({ stdout: '' });
    }
    return Promise.resolve({ stdout: '' });
  });

  await expect(childHostProof(config, unit)).resolves.toMatchObject({ pods: [] });
  expect(host.facts.get(join(journal, 'networkpolicy-deleted.json'))).toStrictEqual({
    name,
    uid: policyUid,
    absent: true,
    observed_at: now,
  });
  const deleted = host.kubectl.mock.calls.some(([, args]) =>
    args
      .join(' ')
      .includes(
        'delete --raw /apis/networking.k8s.io/v1/namespaces/malm-rehearsal/networkpolicies/' + name,
      ),
  );
  expect(deleted).toBe(true);
});

test('recovery discards a pod that was never verified', async () => {
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  host.facts.set(join(journal, 'networkpolicy-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: policyUid,
  });
  host.facts.set(join(journal, 'pod-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: podUid,
  });
  host.kubectl.mockImplementation((_config, args) =>
    args.join(' ').includes('delete')
      ? Promise.resolve({ stdout: '' })
      : Promise.resolve({ stdout: '' }),
  );

  await expect(childHostProof(config, unit)).resolves.toMatchObject({
    pods: [],
  });
  expect(host.facts.get(join(journal, 'pod-deleted.json'))).toStrictEqual({
    name,
    uid: podUid,
    absent: true,
    observed_at: now,
  });
  expect(host.facts.get(join(journal, 'networkpolicy-deleted.json'))).toStrictEqual({
    name,
    uid: policyUid,
    absent: true,
    observed_at: now,
  });
});

test('aborting placement discards the pod without node evidence', async () => {
  const controller = new AbortController();
  const unscheduled = observedPod({ spec: { ...observedPod().spec, nodeName: undefined } });
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    if (line.includes('proxy/configz')) {
      return kubectl({ kubeletconfig: { podPidsLimit: 192 } });
    }
    if (line.includes('get node')) {
      return kubectl(node);
    }
    if (line.includes('get pod')) {
      controller.abort();
      return kubectl(unscheduled);
    }
    if (line.includes('get networkpolicy')) {
      return kubectl(currentPolicy());
    }
    return Promise.resolve({ stdout: '' });
  });

  await expect(prepare(controller.signal)).rejects.toThrow();
  expect(host.facts.get(join(journal, 'pod-deleted.json'))).toStrictEqual({
    name,
    uid: podUid,
    absent: true,
    observed_at: now,
  });
});

test('a placement timeout discards the pending pod', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'], now: new Date(now) });
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    if (line.includes('get node')) {
      return kubectl(node);
    }
    if (line.includes('get pod')) {
      return kubectl(observedPod({ spec: { ...observedPod().spec, nodeName: undefined } }));
    }
    if (line.includes('get networkpolicy')) {
      return kubectl(currentPolicy());
    }
    return Promise.resolve({ stdout: '' });
  });

  const promise = prepare();
  await vi.advanceTimersByTimeAsync(121000);
  await expect(promise).rejects.toThrow('Child pod placement is unconfirmed');
  expect(host.facts.get(join(journal, 'pod-deleted.json'))).toMatchObject({
    name,
    uid: podUid,
    absent: true,
  });
});

test('a retry archives the stopped attempt instead of overwriting its intent', async () => {
  const oldIntent = prepareIntent('90000000-0000-4000-8000-000000000001');
  host.facts.set(join(journal, 'intent.json'), oldIntent);
  host.facts.set(join(journal, 'networkpolicy-created.json'), {
    namespace,
    name,
    intent_id: oldIntent.intent_id,
    uid: policyUid,
  });
  host.facts.set(join(journal, 'pod-created.json'), {
    namespace,
    name,
    intent_id: oldIntent.intent_id,
    uid: podUid,
  });
  host.facts.set(join(journal, 'pod-stopped.json'), {
    identity: {
      namespace,
      name,
      uid: podUid,
      node_name: 'node-a',
      node_uid: nodeUid,
      policy_uid: policyUid,
      pod_pids_limit: 192,
    },
    node_runtime_absent: true,
    policy_absent: true,
    observed_at: now,
  });

  const prepared = await prepare();

  expect(prepared.intent_id).not.toBe(oldIntent.intent_id);
  expect(host.rename).toHaveBeenCalledWith(
    join(journal, 'intent.json'),
    join(journal, 'attempts', oldIntent.intent_id, 'intent.json'),
  );
  // The attempt marker moves last so a crash mid-archive keeps the attempt visible.
  expect(host.rename.mock.calls.at(-1)).toStrictEqual([
    join(journal, 'intent.json'),
    join(journal, 'attempts', oldIntent.intent_id, 'intent.json'),
  ]);
  expect(host.control).not.toHaveBeenCalled();
});

test('a crash mid-archive leaves the stop proof before the attempt marker moves', async () => {
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  host.facts.set(join(journal, 'pod-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: podUid,
  });
  host.facts.set(join(journal, 'pod-stopped.json'), {
    identity: {
      namespace,
      name,
      uid: podUid,
      node_name: 'node-a',
      node_uid: nodeUid,
      policy_uid: policyUid,
      pod_pids_limit: 192,
    },
    node_runtime_absent: true,
    policy_absent: true,
    observed_at: now,
  });

  await prepare();

  // Pod-stopped moves second-to-last and intent last, so a crash between them can
  // never leave an attempt that still looks live.
  expect(host.rename.mock.calls.at(-2)).toStrictEqual([
    join(journal, 'pod-stopped.json'),
    join(journal, 'attempts', intentId, 'pod-stopped.json'),
  ]);
  expect(host.rename.mock.calls.at(-1)).toStrictEqual([
    join(journal, 'intent.json'),
    join(journal, 'attempts', intentId, 'intent.json'),
  ]);
});

test('an image change on retry is accepted once the earlier attempt is proven stopped', async () => {
  const oldIntent = prepareIntent('90000000-0000-4000-8000-000000000001');
  host.facts.set(join(journal, 'intent.json'), {
    ...oldIntent,
    image: 'registry.example/malm/eval/compute@sha256:' + 'f'.repeat(64),
  });
  host.facts.set(join(journal, 'pod-created.json'), {
    namespace,
    name,
    intent_id: oldIntent.intent_id,
    uid: podUid,
  });
  host.facts.set(join(journal, 'pod-stopped.json'), {
    identity: {
      namespace,
      name,
      uid: podUid,
      node_name: 'node-a',
      node_uid: nodeUid,
      policy_uid: policyUid,
      pod_pids_limit: 192,
    },
    node_runtime_absent: true,
    policy_absent: true,
    observed_at: now,
  });

  const prepared = await prepare();

  expect(prepared.intent_id).not.toBe(oldIntent.intent_id);
  expect(host.facts.get(join(journal, 'intent.json'))).toMatchObject({ image });
});

test('a changed bound still raises the intent conflict', async () => {
  host.facts.set(join(journal, 'intent.json'), {
    ...prepareIntent('90000000-0000-4000-8000-000000000001'),
    disk_mib: 64,
  });

  await expect(prepare()).rejects.toThrow(
    'Child intent differs from this exact unit, bound and artifact.',
  );
  expect(host.control).not.toHaveBeenCalled();
});

test('confirm-only recovery stops a crash-orphaned report pod with its full stop proof', async () => {
  host.control.mockClear();
  await prepare();

  // The controller died after node-pids.json and before pod-stopped.json.
  expect(host.facts.get(join(journal, 'pod-stopped.json'))).toBeUndefined();

  await expect(childHostProof(config, unit)).resolves.toMatchObject({
    pods: [
      {
        namespace,
        name,
        uid: podUid,
        node_name: 'node-a',
        node_uid: nodeUid,
        policy_uid: policyUid,
        pod_pids_limit: 192,
      },
    ],
  });
  expect(host.control).toHaveBeenCalledTimes(1);
  expect(host.facts.get(join(journal, 'pod-stopped.json'))).toStrictEqual({
    identity: {
      namespace,
      name,
      uid: podUid,
      node_name: 'node-a',
      node_uid: nodeUid,
      policy_uid: policyUid,
      pod_pids_limit: 192,
    },
    node_runtime_absent: true,
    policy_absent: true,
    observed_at: now,
  });
});

test('recovery refuses pid evidence that differs from what the entry requires', async () => {
  host.control.mockClear();
  await prepare();
  host.facts.set(join(journal, 'node-pids.json'), {
    node_name: 'node-a',
    node_uid: nodeUid,
    pod_pids_limit: 128,
  });

  await expect(childHostProof(config, unit)).rejects.toMatchObject({
    code: 'CHILD_POD_PIDS_MISMATCH',
  });
  expect(host.control).not.toHaveBeenCalled();
});

test('confirm-only recovery stops a crash-orphaned saved-grade pod at concurrency 1', async () => {
  const gradeUnit = 'malm-saved-grade-' + 'c'.repeat(32);
  const gradeJournal = join('/var/lib/malm-controller', 'children', gradeUnit);
  host.facts.set(join(gradeJournal, 'intent.json'), {
    ...prepareIntent(intentId),
    unit: gradeUnit,
    entry: 'controller-grade.js',
  });
  host.facts.set(join(gradeJournal, 'pod-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: podUid,
  });
  host.facts.set(join(gradeJournal, 'networkpolicy-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: policyUid,
  });
  host.facts.set(join(gradeJournal, 'node-pids.json'), {
    node_name: 'node-a',
    node_uid: nodeUid,
    pod_pids_limit: 192,
  });

  await expect(childHostProof(config, gradeUnit, [gradeUnit])).resolves.toMatchObject({
    unit: gradeUnit,
    pods: [{ uid: podUid, policy_uid: policyUid }],
  });
  expect(host.control).toHaveBeenCalledTimes(1);
  expect(host.facts.get(join(gradeJournal, 'pod-stopped.json'))).toMatchObject({
    identity: { uid: podUid },
    policy_absent: true,
  });
});

test('a retained pod is refused by every confirm and stop site', async () => {
  const prepared = await prepare();
  host.facts.set(join(journal, 'retained.json'), {
    reason: 'Child output differs from its declared SHA-256.',
    observed_at: now,
  });
  host.control.mockClear();

  await expect(childHostProof(config, unit)).rejects.toThrow(
    /Child pod .+ was retained at .+\. Journal: .+\. Operator action: .+delete pod .+--uid=/u,
  );
  await expect(stopChildPod(config, prepared)).rejects.toMatchObject({
    code: 'CHILD_POD_RETAINED',
  });

  expect(host.control).not.toHaveBeenCalled();
  expect(host.facts.get(join(journal, 'pod-stopped.json'))).toBeUndefined();
  expect(host.facts.get(join(journal, 'pod-deleted.json'))).toBeUndefined();
});

test('confirm-only reuses a recorded stop proof', async () => {
  const prepared = await prepare();
  host.facts.set(join(prepared.journal, 'pod-stopped.json'), childStopProof(prepared));

  await expect(childHostProof(config, unit)).resolves.toMatchObject({
    pods: [
      {
        namespace,
        name,
        uid: podUid,
        node_name: 'node-a',
        node_uid: nodeUid,
        policy_uid: policyUid,
        pod_pids_limit: 192,
      },
    ],
  });
  expect(host.control).not.toHaveBeenCalled();
});

test('a create whose response was lost is adopted through its journaled fence', async () => {
  const createId = randomUUID();
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  host.facts.set(join(journal, 'pod-requested.json'), {
    metadata: {
      namespace,
      name,
      labels: { 'malm.io/runtime-intent': intentId },
      annotations: { 'malm.io/runtime-create': createId },
    },
  });
  let present = true;
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('delete')) {
      present = false;
      return Promise.resolve({ stdout: '' });
    }
    if (!present) {
      return Promise.resolve({ stdout: '' });
    }
    return kubectl({
      metadata: {
        name,
        namespace,
        uid: podUid,
        labels: { 'malm.io/runtime-intent': intentId },
        annotations: { 'malm.io/runtime-create': createId },
      },
    });
  });

  await expect(childHostProof(config, unit)).resolves.toMatchObject({
    pods: [],
  });
  expect(host.facts.get(join(journal, 'pod-created.json'))).toStrictEqual({
    namespace,
    name,
    intent_id: intentId,
    uid: podUid,
  });
  expect(host.facts.get(join(journal, 'pod-deleted.json'))).toStrictEqual({
    name,
    uid: podUid,
    absent: true,
    observed_at: now,
  });
});

test('a foreign create fence is never adopted', async () => {
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  host.facts.set(join(journal, 'pod-requested.json'), {
    metadata: {
      namespace,
      name,
      labels: { 'malm.io/runtime-intent': intentId },
      annotations: { 'malm.io/runtime-create': randomUUID() },
    },
  });
  host.kubectl.mockImplementation((_config, args) =>
    args.join(' ').includes('get pod')
      ? kubectl({
          metadata: {
            name,
            namespace,
            uid: podUid,
            labels: { 'malm.io/runtime-intent': intentId },
            annotations: { 'malm.io/runtime-create': randomUUID() },
          },
        })
      : Promise.resolve({ stdout: '' }),
  );

  await expect(childHostProof(config, unit)).rejects.toThrow(
    'Child pod, policy or access remains without its original journal.',
  );
  expect(host.facts.get(join(journal, 'pod-created.json'))).toBeUndefined();
});

const deletedKind = (line: string) =>
  line.includes('/pods/')
    ? 'pod'
    : line.includes('/networkpolicies/')
      ? 'networkpolicy'
      : line.includes('/serviceaccounts/')
        ? 'serviceaccount'
        : line.includes('/clusterrolebindings/')
          ? 'clusterrolebinding'
          : line.includes('/clusterroles/')
            ? 'clusterrole'
            : line.includes('/rolebindings/')
              ? 'rolebinding'
              : line.includes('/roles/')
                ? 'role'
                : undefined;
const kindOf = (line: string) =>
  [
    'serviceaccount',
    'clusterrolebinding',
    'clusterrole',
    'rolebinding',
    'role',
    'networkpolicy',
    'pod',
  ].find((kind) => line.includes('get ' + kind + ' '));

const observedOnlinePolicy = () => ({
  ...currentPolicy(),
  spec: {
    ...currentPolicy().spec,
    egress: [
      {
        to: [{ ipBlock: { cidr: '172.18.0.0/16' } }],
        ports: [{ protocol: 'TCP', port: 6443 }],
      },
    ],
  },
});

/** A kubectl double that honours UID-precondition deletes and reports each kind gone. */
const mockOwnedKubectl = (
  pod: () => unknown = observedPod,
  options: { role?: (value: unknown) => unknown; policy?: () => unknown } = {},
) => {
  const deleted = new Set<string>();
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('proxy/configz')) {
      return kubectl({ kubeletconfig: { podPidsLimit: 192 } });
    }
    if (line.includes('get node')) {
      return kubectl(node);
    }
    const kind = kindOf(line);
    if (line.includes('delete')) {
      const removed = deletedKind(line);
      if (removed) {
        deleted.add(removed);
      }
      return Promise.resolve({ stdout: '' });
    }
    if (!kind) {
      return Promise.resolve({ stdout: '' });
    }
    if (deleted.has(kind)) {
      return Promise.resolve({ stdout: '' });
    }
    const value =
      kind === 'pod'
        ? pod()
        : kind === 'networkpolicy'
          ? (options.policy ?? currentPolicy)()
          : observedAccess('get ' + kind + ' ' + name);
    return kubectl(kind === 'role' && options.role ? options.role(value) : value);
  });
};

const prepareOnline = (signal = new AbortController().signal) =>
  prepareChildPod(
    config,
    {
      unit,
      entry: 'controller-judge.js',
      profile: 'online',
      reviewer: { name: reviewer, node: reviewerNode },
      directory,
      diskMiB: 1024,
      egress: [{ cidr: '172.18.0.0/16', port: 6443 }],
    },
    signal,
  );

const observedOnlinePod = () =>
  observedPod({
    spec: {
      ...observedPod().spec,
      serviceAccountName: name,
      containers: [
        {
          name: 'runtime',
          image,
          volumeMounts: [
            { name: 'workspace', mountPath: directory },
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
        { name: 'workspace', emptyDir: { sizeLimit: '1040Mi' } },
        { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
        {
          name: 'api-access',
          projected: {
            defaultMode: 0o440,
            sources: [
              { serviceAccountToken: { path: 'token', expirationSeconds: 3600 } },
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

test('an online child creates its own scoped identity and policy before the pod', async () => {
  mockOwnedKubectl(observedOnlinePod, { policy: observedOnlinePolicy });
  const prepared = await prepareOnline();

  expect(prepared.name).toBe(name);
  expect(host.create.mock.calls.map(([, , kind]) => kind)).toStrictEqual([
    'networkpolicy',
    'serviceaccount',
    'role',
    'rolebinding',
    'clusterrole',
    'clusterrolebinding',
    'pod',
  ]);

  const body = (kind: string) => host.create.mock.calls.find(([, , value]) => value === kind)?.[4];
  expect(body('serviceaccount')).toStrictEqual({
    apiVersion: 'v1',
    kind: 'ServiceAccount',
    metadata: {
      namespace,
      name,
      labels: currentPodLabels(),
    },
    automountServiceAccountToken: false,
  });
  expect(body('role')).toStrictEqual({
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'Role',
    metadata: {
      namespace,
      name,
      labels: currentPodLabels(),
    },
    rules: [
      {
        apiGroups: [''],
        resources: ['pods'],
        resourceNames: [reviewer],
        verbs: ['get'],
      },
      {
        apiGroups: [''],
        resources: ['persistentvolumeclaims'],
        resourceNames: [reviewer],
        verbs: ['get'],
      },
      {
        apiGroups: [''],
        resources: ['pods/exec'],
        resourceNames: [reviewer],
        verbs: ['get', 'create'],
      },
    ],
  });
  expect(body('clusterrole')).toStrictEqual({
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'ClusterRole',
    metadata: { name, labels: currentPodLabels() },
    rules: [
      {
        apiGroups: [''],
        resources: ['nodes'],
        resourceNames: [reviewerNode],
        verbs: ['get'],
      },
    ],
  });
  expect(body('clusterrolebinding')).toStrictEqual({
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'ClusterRoleBinding',
    metadata: { name, labels: currentPodLabels() },
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name },
    subjects: [{ kind: 'ServiceAccount', name, namespace }],
  });
  expect(body('rolebinding')).toStrictEqual({
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'RoleBinding',
    metadata: {
      namespace,
      name,
      labels: currentPodLabels(),
    },
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name },
    subjects: [{ kind: 'ServiceAccount', name, namespace }],
  });
  expect(body('networkpolicy')).toStrictEqual({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { namespace, name, labels: currentPodLabels() },
    spec: {
      podSelector: { matchLabels: { 'malm.io/runtime-name': name, 'malm-runtime': 'child' } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [
        {
          to: [{ ipBlock: { cidr: '172.18.0.0/16' } }],
          ports: [{ protocol: 'TCP', port: 6443 }],
        },
      ],
    },
  });
  const pod = body('pod');
  expect(pod?.['spec']).toStrictEqual(
    childPodSpec({
      image,
      name,
      directory,
      diskMiB: 1024,
      profile: 'online',
    }),
  );
  expect(host.facts.get(join(journal, 'access.json'))).toStrictEqual({
    intent_id: currentIntent(),
    reviewer_pod: reviewer,
    serviceaccount_uid: accessUids.serviceaccount,
    role_uid: accessUids.role,
    rolebinding_uid: accessUids.rolebinding,
    clusterrole_uid: accessUids.clusterrole,
    clusterrolebinding_uid: accessUids.clusterrolebinding,
    observed_at: now,
  });
});

test('an online stop releases the pod, policy and five grants by UID', async () => {
  mockOwnedKubectl(observedOnlinePod, { policy: observedOnlinePolicy });
  const prepared = await prepareOnline();

  await expect(stopChildPod(config, prepared)).resolves.toMatchObject({
    identity: { uid: podUid, policy_uid: policyUid },
    policy_absent: true,
  });

  // The sealed helper proves the pod and policy absent; the controller releases the
  // five grants itself, each by its journaled UID, cluster-scoped ones without `-n`.
  expect(host.facts.get(join(journal, 'pod-stopped.json'))).toMatchObject({
    identity: { uid: podUid, policy_uid: policyUid },
    policy_absent: true,
  });
  for (const [kind, uid] of [
    ['serviceaccount', accessUids.serviceaccount],
    ['role', accessUids.role],
    ['rolebinding', accessUids.rolebinding],
    ['clusterrole', accessUids.clusterrole],
    ['clusterrolebinding', accessUids.clusterrolebinding],
  ] as const) {
    expect(host.facts.get(join(journal, kind + '-deleted.json'))).toStrictEqual({
      name,
      uid,
      absent: true,
      observed_at: now,
    });
    expect(host.facts.get(join(journal, kind + '-delete-' + uid + '.json'))).toStrictEqual({
      apiVersion: 'v1',
      kind: 'DeleteOptions',
      preconditions: { uid },
    });
  }
  const lines = host.kubectl.mock.calls.map(([, args]) => args.join(' '));
  const raw = lines.filter((line) => line.includes('delete --raw'));
  expect(raw).toHaveLength(5);
  for (const kind of [
    'serviceaccounts',
    'roles',
    'rolebindings',
    'clusterroles',
    'clusterrolebindings',
  ]) {
    expect(raw.some((line) => line.includes('/' + kind + '/' + name))).toBe(true);
  }
  // Neither read-back nor deletion of a cluster-scoped grant carries a namespace.
  for (const kind of ['clusterrole', 'clusterrolebinding']) {
    expect(lines.some((line) => line.includes(' -n ') && line.includes(kind + ' ' + name))).toBe(
      false,
    );
  }
  // Every cluster-scoped read is namespaceless; deleteOwnedResource only records
  // success after its follow-up read is empty, so these facts are the proof that
  // nothing is left for GC or an operator.
  const clusterReads = lines.filter(
    (line) => line.includes('get clusterrole ') || line.includes('get clusterrolebinding '),
  );
  expect(clusterReads.length).toBeGreaterThan(0);
  for (const line of clusterReads) {
    expect(line).not.toContain(' -n ');
  }
});

test('a per-child Role that differs from its admitted grant is refused before the pod', async () => {
  mockOwnedKubectl(observedOnlinePod, {
    policy: observedOnlinePolicy,
    role: (observed) => ({
      ...(typeof observed === 'object' && observed !== null ? observed : {}),
      rules: [],
    }),
  });

  await expect(prepareOnline()).rejects.toThrow(
    'Child role differs from its admitted per-pod grant.',
  );
  expect(host.create.mock.calls.some(([, , kind]) => kind === 'pod')).toBe(false);
  expect(host.facts.get(join(journal, 'access.json'))).toBeUndefined();
});

test('an unplaced reviewer node refuses before any child object is created', async () => {
  await expect(
    prepareChildPod(
      config,
      {
        unit,
        entry: 'controller-judge.js',
        profile: 'online',
        reviewer: { name: reviewer, node: '' },
        directory,
        diskMiB: 1024,
        egress: [{ cidr: '172.18.0.0/16', port: 6443 }],
      },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'CHILD_POD_ACCESS_MISSING' });
  expect(host.create).not.toHaveBeenCalled();
  expect(host.mkdir).not.toHaveBeenCalled();
});

/** Replace only the ClusterRole read-back, keeping the lifecycle double for cleanup. */
const mockClusterRoleDrift = (metadata: object) => {
  mockOwnedKubectl(observedOnlinePod, { policy: observedOnlinePolicy });
  const base = host.kubectl.getMockImplementation();
  if (!base) {
    throw new Error('missing kubectl double');
  }
  host.kubectl.mockImplementation((config, args) => {
    if (args.join(' ').includes('get clusterrole ')) {
      return kubectl({
        ...observedAccess('get clusterrole ' + name),
        metadata: { name, uid: accessUids.clusterrole, labels: currentPodLabels(), ...metadata },
      });
    }
    return base(config, args);
  });
};

test('a cluster grant whose name drifts is refused before the pod', async () => {
  mockClusterRoleDrift({ name: 'other-child' });

  await expect(prepareOnline()).rejects.toThrow(
    'Compute resource differs from its original placement intent.',
  );
  expect(host.create.mock.calls.some(([, , kind]) => kind === 'pod')).toBe(false);
  expect(host.facts.get(join(journal, 'access.json'))).toBeUndefined();
});

test('a cluster grant whose UID changes before release is refused and retained', async () => {
  mockOwnedKubectl(observedOnlinePod, { policy: observedOnlinePolicy });
  const prepared = await prepareOnline();
  mockClusterRoleDrift({ uid: randomUUID() });

  await expect(stopChildPod(config, prepared)).rejects.toMatchObject({
    code: 'CHILD_POD_ACCESS_CHANGED',
  });
  expect(host.facts.get(join(journal, 'clusterrole-deleted.json'))).toBeUndefined();
});

test('recovery discards leftover ServiceAccount, Role, bindings and cluster grants', async () => {
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  const accessKinds = [
    ['serviceaccount', accessUids.serviceaccount],
    ['role', accessUids.role],
    ['rolebinding', accessUids.rolebinding],
    ['clusterrole', accessUids.clusterrole],
    ['clusterrolebinding', accessUids.clusterrolebinding],
  ] as const;
  for (const [kind, uid] of accessKinds) {
    const cluster = kind === 'clusterrole' || kind === 'clusterrolebinding';
    host.facts.set(join(journal, kind + '-requested.json'), {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind,
      metadata: {
        ...(cluster ? {} : { namespace }),
        name,
        labels: { 'malm.io/runtime-intent': intentId },
        annotations: { 'malm.io/runtime-create': randomUUID() },
      },
    });
    host.facts.set(join(journal, kind + '-created.json'), {
      ...(cluster ? {} : { namespace }),
      name,
      intent_id: intentId,
      uid,
    });
  }
  const deleted = new Set<string>();
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('delete')) {
      const removed = deletedKind(line);
      if (removed) {
        deleted.add(removed);
      }
      return Promise.resolve({ stdout: '' });
    }
    const kind = kindOf(line);
    if (!kind || kind === 'pod' || kind === 'networkpolicy') {
      return Promise.resolve({ stdout: '' });
    }
    if (deleted.has(kind)) {
      return Promise.resolve({ stdout: '' });
    }
    const uid =
      kind === 'serviceaccount'
        ? accessUids.serviceaccount
        : kind === 'role'
          ? accessUids.role
          : kind === 'rolebinding'
            ? accessUids.rolebinding
            : kind === 'clusterrole'
              ? accessUids.clusterrole
              : accessUids.clusterrolebinding;
    const requested = computeResourceRequestSchema.safeParse(
      host.facts.get(join(journal, kind + '-requested.json')),
    ).data;
    const objects = childAccessObjects({
      namespace,
      name,
      intent: intentId,
      reviewer,
      node: reviewerNode,
    });
    return kubectl({
      ...(kind === 'serviceaccount'
        ? { automountServiceAccountToken: false }
        : kind === 'role'
          ? { rules: objects.role.rules }
          : kind === 'rolebinding'
            ? { roleRef: objects.rolebinding.roleRef, subjects: objects.rolebinding.subjects }
            : kind === 'clusterrole'
              ? { rules: objects.clusterrole.rules }
              : {
                  roleRef: objects.clusterrolebinding.roleRef,
                  subjects: objects.clusterrolebinding.subjects,
                }),
      metadata: {
        ...(kind === 'clusterrole' || kind === 'clusterrolebinding' ? {} : { namespace }),
        name,
        uid,
        labels: { ...labels, 'malm.io/runtime-intent': intentId },
        annotations: requested?.metadata.annotations,
      },
    });
  });

  await expect(childHostProof(config, unit)).resolves.toMatchObject({ pods: [] });
  for (const [kind, uid] of accessKinds) {
    expect(host.facts.get(join(journal, kind + '-deleted.json'))).toStrictEqual({
      name,
      uid,
      absent: true,
      observed_at: now,
    });
  }
  // Nothing cluster-scoped survives recovery: both reads are empty and namespaceless.
  for (const kind of ['clusterrole', 'clusterrolebinding']) {
    const observed = await host.kubectl(config, [
      'get',
      kind,
      name,
      '--ignore-not-found',
      '-o',
      'json',
    ]);
    expect(observed.stdout).toBe('');
  }
  expect(host.control).not.toHaveBeenCalled();
});
