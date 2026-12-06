import type * as FileSystem from 'node:fs/promises';
import { afterAll, afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { openDatabase, type Database } from '../../../database/connection.ts';
import { controllerLaunchAbandonedCause } from '@malm/eval-contracts';
import { executionControllerConfigSchema } from './config.schema.ts';
import { recoverControllerAttempt } from './recovery.ts';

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
    recordPod: Mock<() => Promise<void>>;
    holdFinalization: Mock<() => Promise<void>>;
    reportError: Mock<(...value: unknown[]) => Promise<void>>;
  } => ({
    mkdir: vi.fn(),
    optionalControllerFact: vi.fn(),
    saveControllerFact: vi.fn(),
    withControllerAttempt: vi.fn(),
    releaseUnstarted: vi.fn(),
    markUncertain: vi.fn(),
    recordPod: vi.fn(),
    holdFinalization: vi.fn(),
    reportError: vi.fn(),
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
  releaseUnstartedTrial: host.releaseUnstarted,
  markTrialUncertain: host.markUncertain,
  recordTrialPod: host.recordPod,
  holdTrialFinalization: host.holdFinalization,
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
