import type * as FileSystem from 'node:fs/promises';
import { afterAll, afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { openDatabase, type Database } from '../../../database/connection.ts';
import { controllerLaunchAbandonedCause } from '@malm/eval-contracts';
import { executionControllerConfigSchema } from './config.schema.ts';
import { recoverControllerAttempt } from './recovery.ts';
import { controllerAttemptDirectory } from './runtime.ts';
import { computeAllocationSchema } from './runtime/compute.schema.ts';
import { controllerRuntimeLocation } from './runtime/paths.ts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from './sandbox/kubernetes.ts';

type InClusterHost = { unit: string; runner: string; observed_at: string };

const host = vi.hoisted(
  (): {
    mkdir: Mock<(path: string, options?: object) => Promise<void>>;
    optionalControllerFact: Mock<(path: string, schema: unknown) => Promise<unknown>>;
    saveControllerFact: Mock<(path: string, value: object) => Promise<void>>;
    withControllerAttempt: Mock<
      (
        pool: Database,
        scope: unknown,
        fn: (client: unknown, row: unknown) => Promise<unknown>,
      ) => Promise<unknown>
    >;
    releaseUnstarted: Mock<
      (
        pool: Database,
        scope: unknown,
        proof: { host: InClusterHost; cause?: unknown },
      ) => Promise<void>
    >;
    markUncertain: Mock<() => Promise<void>>;
    recordPod: Mock<(pool: Database, scope: unknown, identity: unknown) => Promise<unknown>>;
    holdFinalization: Mock<(...args: unknown[]) => Promise<void>>;
    control: Mock<(config: unknown, request: object) => Promise<unknown>>;
    reportError: Mock<(...value: unknown[]) => Promise<void>>;
    retainedRuntime: Mock<(config: unknown, root: string) => Promise<unknown>>;
    stopCompute: Mock<(config: unknown, allocation: unknown) => Promise<void>>;
    releaseCompute: Mock<(config: unknown, pool: Database, group: unknown) => Promise<unknown>>;
    observePlacement: Mock<(config: unknown, expected: unknown) => Promise<unknown>>;
  } => ({
    mkdir: vi.fn(),
    optionalControllerFact: vi.fn(),
    saveControllerFact: vi.fn(),
    withControllerAttempt: vi.fn(),
    releaseUnstarted: vi.fn(),
    markUncertain: vi.fn(),
    recordPod: vi.fn(),
    holdFinalization: vi.fn(),
    control: vi.fn(),
    reportError: vi.fn(),
    retainedRuntime: vi.fn(),
    stopCompute: vi.fn(),
    releaseCompute: vi.fn(),
    observePlacement: vi.fn(),
  }),
);

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FileSystem>();
  return { ...actual, mkdir: host.mkdir };
});
vi.mock('./state.ts', () => ({
  optionalControllerFact: host.optionalControllerFact,
  saveControllerFact: host.saveControllerFact,
}));
vi.mock('./diagnostics.ts', () => ({
  ControllerOperationError: class ControllerOperationError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
  reportControllerError: host.reportError,
  describeControllerFailure: () => ({
    code: 'CONTROLLER_LAUNCH_FAILED',
    message: 'fixture launch failure',
    next: 'retry',
  }),
}));
vi.mock('./runtime.ts', () => ({
  controllerAttemptDirectory: () => '/var/lib/malm-controller/runs/execution/trial/1',
}));
vi.mock('./ownership.ts', () => ({
  withControllerAttempt: host.withControllerAttempt,
  recordTrialSandbox: host.recordPod,
}));
vi.mock('./ownership-release.ts', () => ({
  releaseUnstartedTrial: host.releaseUnstarted,
  markTrialUncertain: host.markUncertain,
  holdTrialFinalization: host.holdFinalization,
}));

vi.mock('./control.ts', () => ({ kubernetesControl: host.control }));
vi.mock('./release.ts', () => ({ retainedControllerRuntime: host.retainedRuntime }));
vi.mock('./runtime/compute-lifecycle.ts', () => ({
  stopComputeRuntime: host.stopCompute,
  releaseSettledComputeGroup: host.releaseCompute,
}));
vi.mock('./runtime/compute-placement.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  observeComputePlacement: host.observePlacement,
}));

const now = '2026-11-25T20:00:00.000Z';
const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
};
const unit = 'malm-kube-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);

const inClusterConfig = executionControllerConfigSchema.parse({
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_ID: scope.controller_id,
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_CHILD_HOME: '/private/home',
  CONTROLLER_CHILD_TOKEN_FILE: '/var/run/secrets/malm-child/token',
  CONTROLLER_LOCAL_INSTALL: '1',
  CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443"]',
  CONTROLLER_COMPUTE_IMAGE: 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_REGISTRY_ENDPOINT: 'https://registry.example',
  CONTROLLER_REGISTRY_CA_FILE: '/private/registry/ca.crt',
  CONTROLLER_REGISTRY_CERT_FILE: '/private/registry/tls.crt',
  CONTROLLER_REGISTRY_KEY_FILE: '/private/registry/tls.key',
  CONTROLLER_NAMESPACE: 'malm-trials',
  CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
  CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
  CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
  CONTROLLER_ADMISSION_ENABLED: '0',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'test',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'fixture-access-key',
  S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
});

const pool = openDatabase('postgresql://malm_controller:fixture-db-password@127.0.0.1/malm');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
  vi.clearAllMocks();
  host.optionalControllerFact.mockResolvedValue(null);
  host.saveControllerFact.mockResolvedValue(undefined);
  host.mkdir.mockResolvedValue(undefined);
  host.withControllerAttempt.mockImplementation((_pool, _scope, fn) =>
    fn({}, { task_may_have_started: false, launch_intent: null }),
  );
  host.releaseUnstarted.mockResolvedValue(undefined);
  host.markUncertain.mockResolvedValue(undefined);
  host.reportError.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await pool.$client.end();
});

test('an in-cluster no-start proof proves the host absent', async () => {
  await expect(recoverControllerAttempt(inClusterConfig, pool, scope)).resolves.toBe(
    'released-unstarted',
  );

  const proof = host.releaseUnstarted.mock.calls[0]?.[2];
  expect(proof?.host).toStrictEqual({ unit, runner: 'in_cluster', observed_at: now });
  // An unrecorded release still names its own cause and reports it once.
  expect(proof?.cause).toStrictEqual(controllerLaunchAbandonedCause);
  expect(host.reportError).toHaveBeenCalledTimes(1);
});

test('a released attempt keeps the cause its launch recorded', async () => {
  const cause = {
    code: 'CHILD_STAGING_FAILED',
    message: 'Child input staging failed; the pod never received its invocation.',
    next: 'Retry the execution; the unverified pod is deleted by UID.',
  };
  const fact = {
    protocol: 'controller_launch_failure_v1' as const,
    scope,
    cause,
    observed_at: now,
  };
  host.optionalControllerFact.mockImplementation((path: string) =>
    Promise.resolve(path.endsWith('/launch-failure.json') ? fact : null),
  );

  await expect(recoverControllerAttempt(inClusterConfig, pool, scope)).resolves.toBe(
    'released-unstarted',
  );

  expect(host.releaseUnstarted.mock.calls[0]?.[2]?.cause).toStrictEqual(cause);
  // The launch job already reported this failure; recovery must not repeat it.
  expect(host.reportError).not.toHaveBeenCalled();
});

test('a recovered unstarted compute attempt waits for its group before releasing', async () => {
  const root = controllerAttemptDirectory(inClusterConfig, scope);
  const runtime = controllerRuntimeLocation(inClusterConfig.CONTROLLER_STATE_DIRECTORY, scope);
  const name = 'runtime-' + unit.slice('malm-kube-'.length);
  const requested = {
    scope,
    unit,
    artifact_sha256: 'a'.repeat(64),
    runtime_directory: runtime.directory,
    compute_name: name,
  };
  const compute = computeAllocationSchema.parse({
    name,
    namespace: 'malm-trials',
    image: inClusterConfig.CONTROLLER_COMPUTE_IMAGE,
    intent_id: '50000000-0000-4000-8000-000000000001',
    placement: {
      pod_uid: '60000000-0000-4000-8000-000000000001',
      claim_uid: '60000000-0000-4000-8000-000000000002',
      volume_uid: '60000000-0000-4000-8000-000000000003',
      volume_name: 'pvc-fixture',
      node_name: 'node-a',
      node_uid: '60000000-0000-4000-8000-000000000004',
      artifact_sha256: 'a'.repeat(64),
    },
  });
  const facts: Record<string, unknown> = {
    [root + '/runtime-requested.json']: requested,
    [`/var/lib/malm-controller/compute/${name}/placement.json`]: compute,
  };
  host.optionalControllerFact.mockImplementation((path: string) =>
    Promise.resolve(facts[path] ?? null),
  );
  host.retainedRuntime.mockResolvedValue(inClusterConfig);
  host.stopCompute.mockResolvedValue(undefined);
  host.releaseCompute.mockResolvedValue(null);

  await expect(recoverControllerAttempt(inClusterConfig, pool, scope)).resolves.toBe(
    'waiting-for-compute-group',
  );

  expect(host.stopCompute.mock.calls).toStrictEqual([[inClusterConfig, compute]]);
  expect(host.saveControllerFact.mock.calls).toStrictEqual([
    [
      root + '/compute-no-start-ready.json',
      { scope, compute_name: name, placement: 'not_requested' },
    ],
  ]);
  expect(host.releaseCompute.mock.calls).toStrictEqual([
    [inClusterConfig, pool, { allocation: compute, scopes: [scope] }],
  ]);
  // The group still holds other members, so this attempt keeps its unreleased trial.
  expect(host.mkdir).not.toHaveBeenCalled();
  expect(host.releaseUnstarted).not.toHaveBeenCalled();
});

test('a compute pod placed after its launch stopped waiting is adopted, stopped and released', async () => {
  const root = controllerAttemptDirectory(inClusterConfig, scope);
  const runtime = controllerRuntimeLocation(inClusterConfig.CONTROLLER_STATE_DIRECTORY, scope);
  const name = 'runtime-' + unit.slice('malm-kube-'.length);
  const journal = `/var/lib/malm-controller/compute/${name}`;
  const identity = {
    name,
    namespace: 'malm-trials',
    intent_id: '50000000-0000-4000-8000-000000000001',
  };
  const intent = {
    ...identity,
    scope,
    image: inClusterConfig.CONTROLLER_COMPUTE_IMAGE,
    disk_mib: 1024,
    artifact_sha256: 'a'.repeat(64),
  };
  const compute = computeAllocationSchema.parse({
    ...identity,
    image: intent.image,
    placement: {
      pod_uid: '60000000-0000-4000-8000-000000000001',
      claim_uid: '60000000-0000-4000-8000-000000000002',
      volume_uid: '60000000-0000-4000-8000-000000000003',
      volume_name: 'pvc-fixture',
      node_name: 'node-a',
      node_uid: '60000000-0000-4000-8000-000000000004',
      artifact_sha256: 'a'.repeat(64),
    },
  });
  const facts: Record<string, unknown> = {
    [root + '/runtime-requested.json']: {
      scope,
      unit,
      artifact_sha256: 'a'.repeat(64),
      runtime_directory: runtime.directory,
      compute_name: name,
    },
    [journal + '/placement-intent.json']: intent,
    [journal + '/pod-created.json']: { ...identity, uid: compute.placement.pod_uid },
    [journal + '/pvc-created.json']: { ...identity, uid: compute.placement.claim_uid },
  };
  host.optionalControllerFact.mockImplementation((path: string) =>
    Promise.resolve(facts[path] ?? null),
  );
  host.retainedRuntime.mockResolvedValue(inClusterConfig);
  host.observePlacement.mockResolvedValue(compute);
  host.stopCompute.mockResolvedValue(undefined);
  host.releaseCompute.mockResolvedValue({ workspace_absent: true });

  await expect(recoverControllerAttempt(inClusterConfig, pool, scope)).resolves.toBe(
    'released-unstarted',
  );

  expect(host.observePlacement.mock.calls).toStrictEqual([
    [
      inClusterConfig,
      { ...intent, podUid: compute.placement.pod_uid, claimUid: compute.placement.claim_uid },
    ],
  ]);
  expect(host.saveControllerFact.mock.calls.slice(0, 2)).toStrictEqual([
    [journal + '/placement.json', compute],
    [
      root + '/compute-no-start-ready.json',
      { scope, compute_name: name, placement: 'not_requested' },
    ],
  ]);
  expect(host.stopCompute.mock.calls).toStrictEqual([[inClusterConfig, compute]]);
  expect(host.releaseCompute.mock.calls).toStrictEqual([
    [inClusterConfig, pool, { allocation: compute, scopes: [scope] }],
  ]);
  expect(host.releaseUnstarted).toHaveBeenCalledTimes(1);
});

test('a compute pod that was never placed keeps the attempt unrecovered', async () => {
  const root = controllerAttemptDirectory(inClusterConfig, scope);
  const runtime = controllerRuntimeLocation(inClusterConfig.CONTROLLER_STATE_DIRECTORY, scope);
  const name = 'runtime-' + unit.slice('malm-kube-'.length);
  const journal = `/var/lib/malm-controller/compute/${name}`;
  const identity = {
    name,
    namespace: 'malm-trials',
    intent_id: '50000000-0000-4000-8000-000000000001',
  };
  const facts: Record<string, unknown> = {
    [root + '/runtime-requested.json']: {
      scope,
      unit,
      artifact_sha256: 'a'.repeat(64),
      runtime_directory: runtime.directory,
      compute_name: name,
    },
    [journal + '/placement-intent.json']: {
      ...identity,
      scope,
      image: inClusterConfig.CONTROLLER_COMPUTE_IMAGE,
      disk_mib: 1024,
      artifact_sha256: 'a'.repeat(64),
    },
    [journal + '/pod-created.json']: { ...identity, uid: '60000000-0000-4000-8000-000000000001' },
    [journal + '/pvc-created.json']: { ...identity, uid: '60000000-0000-4000-8000-000000000002' },
  };
  host.optionalControllerFact.mockImplementation((path: string) =>
    Promise.resolve(facts[path] ?? null),
  );
  host.retainedRuntime.mockResolvedValue(inClusterConfig);
  // A pending pod has no node yet.
  host.observePlacement.mockResolvedValue(null);

  await expect(recoverControllerAttempt(inClusterConfig, pool, scope)).rejects.toThrow(
    'Compute placement is incomplete and its pod is not placed',
  );
  expect(host.saveControllerFact).not.toHaveBeenCalled();
  expect(host.stopCompute).not.toHaveBeenCalled();
  expect(host.releaseUnstarted).not.toHaveBeenCalled();
});

test('a recovered started attempt stops its pod and keeps an unknown outcome for capture', async () => {
  const root = controllerAttemptDirectory(inClusterConfig, scope);
  const runtime = controllerRuntimeLocation(inClusterConfig.CONTROLLER_STATE_DIRECTORY, scope);
  const launch = {
    protocol: 'kubernetes_attempt_v1' as const,
    intent_id: '50000000-0000-4000-8000-000000000002',
    pod_name: 'trial-' + 'e'.repeat(32),
    namespace: 'malm-trials',
    image: 'registry.example/fixture@sha256:' + 'c'.repeat(64),
    artifact_sha256: 'a'.repeat(64),
    pod_spec_sha256: 'd'.repeat(64),
    created_at: now,
  };
  const intent = kubernetesIntentRecord(launch);
  const operation = {
    protocol: 'controller_kubernetes_v1',
    directory: root,
    scope,
    intent_id: launch.intent_id,
  };
  const identity = {
    namespace: launch.namespace,
    name: launch.pod_name,
    uid: '60000000-0000-4000-8000-000000000011',
    disk_uid: '60000000-0000-4000-8000-000000000012',
    node_name: 'node-a',
    node_uid: '60000000-0000-4000-8000-000000000013',
    volume_uid: '60000000-0000-4000-8000-000000000014',
  };
  const sandbox = kubernetesSandboxRecord(identity, launch.intent_id);
  const stop = { identity, node_runtime_absent: true as const, observed_at: now };
  const proof = kubernetesProofRecord(stop);
  const facts: Record<string, unknown> = {
    [root + '/runtime-requested.json']: {
      scope,
      unit,
      artifact_sha256: 'a'.repeat(64),
      runtime_directory: runtime.directory,
    },
    [root + '/launch-intent.json']: { scope, intent, operation },
  };
  host.optionalControllerFact.mockImplementation((path: string) =>
    Promise.resolve(facts[path] ?? null),
  );
  host.withControllerAttempt.mockImplementation((_pool, _scope, fn) =>
    fn({}, { task_may_have_started: true, launch_intent: intent, sandbox: null }),
  );
  host.retainedRuntime.mockResolvedValue(inClusterConfig);
  host.control.mockImplementation((_config, request) =>
    Promise.resolve(
      'operation' in request && request.operation === 'observe'
        ? { state: 'ready', identity, phase: 'Running', image_ids: [null] }
        : stop,
    ),
  );
  host.recordPod.mockResolvedValue(sandbox);
  host.holdFinalization.mockResolvedValue(undefined);

  await expect(recoverControllerAttempt(inClusterConfig, pool, scope)).resolves.toBe(
    'retained-for-capture',
  );

  expect(host.control.mock.calls).toStrictEqual([
    [inClusterConfig, { ...operation, operation: 'observe' }],
    [inClusterConfig, { ...operation, operation: 'stop', identity }],
  ]);
  expect(host.recordPod.mock.calls).toStrictEqual([[pool, scope, sandbox]]);
  // No member completion exists, so the outcome stays unknown and capture keeps it held.
  expect(host.saveControllerFact.mock.calls).toStrictEqual([
    [root + '/launch-intent.json', { scope, intent, operation }],
    [
      root + '/outcome.json',
      {
        scope,
        result: { execution_id: scope.execution_id, status: 'unknown' },
        proof,
        directory: runtime.directory + '/run',
      },
    ],
  ]);
  expect(host.holdFinalization.mock.calls).toStrictEqual([
    [pool, scope, { proof, uncertain: true }],
  ]);
});
