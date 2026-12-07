import type * as FileSystem from 'node:fs/promises';
import type { TimerOptions } from 'node:timers';
import type * as Timers from 'node:timers/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { openDatabase, type Database } from '../../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  evalConfigSchema,
  controllerRuntimeGroupResultSchema,
  controllerRuntimeResultSchema,
  type ControllerScope,
} from '@malm/eval-contracts';
import { controllerTrialLeaseMs } from './lease.ts';
import { executionControllerConfigSchema } from './config.schema.ts';
import type * as controlModule from './control.ts';
import { ControllerLaunchSkippedError } from './diagnostics.ts';
import { LinearObservationError } from './observation.ts';
import { runControllerTrials } from './runtime.ts';

const host = vi.hoisted(
  (): {
    place: Mock<
      (input: {
        scope: ControllerScope;
        contextId: string;
        environment: { apparmor?: string; network?: string };
      }) => Promise<unknown>
    >;
    runBoundedChild: Mock<
      (
        config: unknown,
        input: {
          invocation: {
            assignment: {
              directory: string;
              environment: Record<string, string>;
              kubernetes?: { apparmor?: string; candidate_env?: string[] };
            };
          };
          dispatch: (line: string) => Promise<{ status: string }>;
        },
      ) => Promise<{ code: number | null; stdout: string; stderr: string }>
    >;
    kubernetesControl: Mock<
      (
        config: unknown,
        request: {
          operation: string;
          identity?: object;
          scope?: ControllerScope;
        },
      ) => Promise<unknown>
    >;
    saveControllerFact: Mock<(path: string, value: object) => Promise<void>>;
    readControllerWork: Mock<(pool: unknown, scope: ControllerScope) => Promise<unknown>>;
    controllerTargetCredentials: Mock<
      (
        config: unknown,
        pool: unknown,
        scope: ControllerScope,
        ...rest: unknown[]
      ) => Promise<unknown>
    >;
    controllerModelCredential: Mock<
      (
        config: unknown,
        pool: unknown,
        scope: ControllerScope,
        ...rest: unknown[]
      ) => Promise<unknown>
    >;
    holdTrialFinalization: Mock<(...args: unknown[]) => Promise<void>>;
    markTrialUncertain: Mock<(...args: unknown[]) => Promise<void>>;
    renewTrialLease: Mock<(pool: unknown, scope: ControllerScope) => Promise<boolean>>;
  } => ({
    place: vi.fn(),
    runBoundedChild: vi.fn(),
    kubernetesControl: vi.fn(),
    saveControllerFact: vi.fn(),
    readControllerWork: vi.fn(),
    controllerTargetCredentials: vi.fn(),
    controllerModelCredential: vi.fn(),
    holdTrialFinalization: vi.fn(),
    markTrialUncertain: vi.fn(),
    renewTrialLease: vi.fn(),
  }),
);

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    mkdir: () => Promise.resolve(),
    lstat: async () => {
      const info = await actual.lstat('.');
      Object.defineProperty(info, 'uid', { value: 0 });
      return info;
    },
    chown: () => Promise.resolve(),
    lchown: () => Promise.resolve(),
    chmod: () => Promise.resolve(),
  };
});
// Route heartbeat sleeps through the same fake clock as the deadline timers.
vi.mock('node:timers/promises', async (original) => ({
  ...(await original<typeof Timers>()),
  setTimeout: <T>(ms?: number, value?: T, options?: TimerOptions) =>
    new Promise<T | undefined>((resolve, reject) => {
      const signal = options?.signal;
      signal?.throwIfAborted();
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve(value);
      }, ms);
      const abort = () => {
        clearTimeout(timer);
        reject(new Error('Heartbeat sleep aborted.'));
      };
      signal?.addEventListener('abort', abort, { once: true });
    }),
}));
vi.mock('./runtime/placement.ts', () => ({ placeControllerTrial: host.place }));
vi.mock('./runtime/child.ts', () => ({
  runBoundedChild: host.runBoundedChild,
}));
vi.mock('./control.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof controlModule>()),
  kubernetesControl: host.kubernetesControl,
}));
vi.mock('./state.ts', () => ({ saveControllerFact: host.saveControllerFact }));
vi.mock('./credentials.ts', () => ({
  controllerTargetCredentials: host.controllerTargetCredentials,
}));
vi.mock('./model.ts', () => ({
  controllerModelCredential: host.controllerModelCredential,
  groupedRehearsalNonce: (nonce: string) => nonce,
}));
vi.mock('./preparation/inputs.ts', () => ({ copyControllerInputs: vi.fn() }));
vi.mock('./runtime/completion.ts', () => ({
  readControllerMemberCompletion: vi.fn(),
}));
vi.mock('./runtime/compute-placement.ts', () => ({
  computeName: vi.fn(),
  placeComputeRuntime: vi.fn(),
}));
vi.mock('./runtime/compute-inputs.ts', () => ({ stageComputeInputs: vi.fn() }));
vi.mock('./runtime/compute-access.ts', () => ({
  grantComputeTrialAccess: vi.fn(),
  revokeComputeTrialAccess: vi.fn(),
}));
vi.mock('./telemetry.ts', () => ({
  measureControllerPhase: (_phase: string, work: () => Promise<unknown>) => work(),
  observeControllerAgent: vi.fn(),
}));
vi.mock('./ownership.ts', () => ({
  holdTrialFinalization: host.holdTrialFinalization,
  markTrialUncertain: host.markTrialUncertain,
  renewTrialLease: host.renewTrialLease,
}));
vi.mock('./work.ts', () => ({
  readControllerWork: host.readControllerWork,
}));

const artifact = 'a'.repeat(64);
const certificate =
  '-----BEGIN CERTIFICATE-----\n' + 'A'.repeat(120) + '\n-----END CERTIFICATE-----';
const candidate = {
  kind: 'cli' as const,
  identity: { name: 'candidate' },
  inspection: { kind: 'cli' as const, command: 'example' },
  runtime: {
    kind: 'docker' as const,
    image: 'registry.example/malm/eval/trial@sha256:' + 'b'.repeat(64),
    image_id: 'sha256:' + 'c'.repeat(64),
    platform: 'linux/amd64' as const,
    agent_installations: ['codex 1.0.0'],
    working_directory: '/workspace',
  },
  command: 'example',
  args: [],
};
const configFor = () =>
  evalConfigSchema.parse({
    name: 'MTEST group',
    evaluation_id: 'mtest-group',
    company: {
      id: 'malm',
      name: 'Malm',
      logo_url: 'https://example.com/logo.svg',
      product: { id: 'mtest', name: 'MTEST' },
    },
    source: { kind: 'local', path: 'example' },
    interface: { kind: 'cli', command: 'example' },
    env: { EXAMPLE_API_KEY: { kind: 'env', from_env: 'EXAMPLE_API_KEY' } },
    agents: [
      {
        kind: 'codex',
        model: 'gpt-5.5',
        auth: { kind: 'api-key', key_env: 'EXAMPLE_API_KEY' },
      },
    ],
    settings: { repetitions: 3, concurrency: 1, network: 'sealed' },
    scenarios: [
      {
        id: 'update',
        prompt: 'Update MTEST-1.',
        requirements: [
          {
            id: 'help',
            kind: 'cli',
            match: { any_of: [{ prefix: ['example', '--help'] }] },
            expect: { exit_code: 0 },
          },
        ],
      },
    ],
  });
const frozen = configFor();
const configSha = canonicalJson(toJsonValue(frozen)).hash;
const executionId = '20000000-0000-4000-8000-000000000001';
const scopes: ControllerScope[] = [1, 2, 3].map((repetition) => ({
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: executionId,
  trial_id: `scenario-0-coding-agent-0-repeat-${String(repetition)}`,
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
}));
const [failed, ordinary, declaring] = scopes;
if (!failed || !ordinary || !declaring) {
  throw new Error('Fixture requires three grouped members.');
}
const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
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
  CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8080',
  CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
  CONTROLLER_ADMISSION_ENABLED: '0',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'test',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'fixture-access-key',
  S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
});
const pool: Database = openDatabase(
  'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
);
const store: ObjectStore = {
  writeStaging: () => Promise.reject(new Error('Unexpected staging write.')),
  verify: () => Promise.reject(new Error('Unexpected verify.')),
  seal: () => Promise.reject(new Error('Unexpected seal.')),
  deleteStaging: () => Promise.reject(new Error('Unexpected delete.')),
  putJson: () => Promise.reject(new Error('Unexpected put.')),
  readJson: () => Promise.reject(new Error('Unexpected read.')),
  readVerified: () => Promise.reject(new Error('Unexpected read.')),
  close: () => undefined,
};

const workFor = (scope: ControllerScope) => ({
  evaluation_id: executionId,
  input_manifest: {
    key: 'inputs/fixture',
    sha256: 'c'.repeat(64),
    bytes: 100,
    revision: 1,
  },
  prepared_image: null,
  config: frozen,
  candidate,
  resources: {
    concurrency: 1,
    cpu_millis: 1000,
    memory_mib: 2048,
    pids: 256,
    disk_mib: 1024,
  },
  attempt: {
    trial_id: scope.trial_id,
    scenario_id: 'update',
    coding_agent_index: 0,
    repetition: Number(scope.trial_id.slice(-1)),
    attempt: 1,
    execution_id: executionId,
    status: 'queued' as const,
  },
});

const placementFor = (scope: ControllerScope, contextId: string) => ({
  operation: { scope },
  placement: {
    scope,
    intent: {
      protocol: 'kubernetes_attempt_v1',
      intent_id: randomUUID(),
      pod_name: 'trial-' + contextId.replaceAll('-', ''),
      namespace: 'malm-rehearsal',
      image: candidate.runtime.image,
      artifact_sha256: artifact,
      pod_spec_sha256: 'd'.repeat(64),
      created_at: new Date().toISOString(),
    },
    identity: {
      namespace: 'malm-rehearsal',
      name: 'trial-' + contextId.replaceAll('-', ''),
      uid: 'pod-uid',
      disk_uid: 'disk-uid',
      volume_uid: 'volume-uid',
      node_name: 'node',
      node_uid: 'node-uid',
    },
  },
});

const replies: Array<{ status: string }> = [];
const resources = {
  memory_max: '1G',
  swap_max: '0',
  pids_max: '256',
  cpu_max: '100%',
  memory_peak: '100M',
};

type ChildInput = {
  dispatch: (line: string) => Promise<{ status: string }>;
  invocation: { assignment: { directory: string } };
};

const dispatchStarts = async (input: ChildInput) => {
  const directory = input.invocation.assignment.directory;
  for (const scope of scopes) {
    replies.push(
      await input.dispatch(
        JSON.stringify({
          protocol: 'controller_kubernetes_v1',
          request_id: randomUUID(),
          event: 'trial_start',
          trial_id: scope.trial_id,
          attempt: scope.attempt,
          harbor_trial_id: randomUUID(),
          harbor_directory: join(
            directory,
            'trials',
            scope.trial_id,
            'attempts',
            String(scope.attempt),
            'evidence',
            'harbor',
            `${scope.trial_id}__a${String(scope.attempt)}`,
          ),
        }),
      ),
    );
  }
};

const completeGroup = () => ({
  code: 0,
  stdout: JSON.stringify(
    controllerRuntimeGroupResultSchema.parse({
      execution_id: executionId,
      status: 'completed',
      resources,
      attempts: scopes.map((scope) => ({
        trial_id: scope.trial_id,
        attempt: scope.attempt,
        status: 'completed',
      })),
    }),
  ),
  stderr: '',
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  replies.length = 0;
  host.readControllerWork.mockImplementation((_pool, scope) => Promise.resolve(workFor(scope)));
  host.controllerTargetCredentials.mockImplementation((_config, _pool, scope) =>
    Promise.resolve({
      scope,
      config_sha256: configSha,
      environment: {},
      candidate_env: [],
      secrets: [],
      policy: [],
      egress: [],
    }),
  );
  host.controllerModelCredential.mockImplementation((_config, _pool, scope) =>
    Promise.resolve({
      base_url: 'https://10.68.0.2:8080',
      nonce: 'nonce-' + scope.trial_id.padEnd(43, '0'),
      network: {
        model_gateway: { address: '10.68.0.2', port: 8080 },
        model_ca: certificate,
      },
    }),
  );
  host.place.mockImplementation(({ scope, contextId }) => {
    if (scope.trial_id === failed.trial_id) {
      return Promise.reject(
        new LinearObservationError(
          'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE',
          'The controller has no Linear read credential.',
        ),
      );
    }
    return Promise.resolve(placementFor(scope, contextId));
  });
  host.kubernetesControl.mockImplementation((_config, request) =>
    Promise.resolve({
      identity: request.identity,
      node_runtime_absent: true,
      observed_at: new Date().toISOString(),
    }),
  );
  host.runBoundedChild.mockImplementation(async (_config, input) => {
    await dispatchStarts(input);
    return completeGroup();
  });
  host.saveControllerFact.mockResolvedValue();
  host.holdTrialFinalization.mockResolvedValue();
  host.markTrialUncertain.mockResolvedValue();
  host.renewTrialLease.mockResolvedValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await pool.$client.end();
});

test('one member observation failure denies only that member and siblings continue', async () => {
  const local = { ...config, CONTROLLER_TRIAL_APPARMOR: 'local-unavailable' as const };
  await expect(
    runControllerTrials(
      local,
      pool,
      store,
      scopes.map((scope) => ({ scope, claimedAt: 0 })),
      new AbortController().signal,
      () => Promise.resolve(),
      true,
    ),
  ).resolves.toBeUndefined();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied', 'granted', 'granted']);
  expect(host.markTrialUncertain).not.toHaveBeenCalled();
  const stopped = host.kubernetesControl.mock.calls
    .filter(([, request]) => request.operation === 'stop')
    .map(([, request]) => request.scope?.trial_id);
  expect(stopped).toStrictEqual([ordinary.trial_id, declaring.trial_id]);
  // The trial AppArmor mode reaches every placement and the control child's assignment.
  expect(host.place.mock.calls.map(([input]) => input.environment.apparmor)).toStrictEqual([
    'local-unavailable',
    'local-unavailable',
    'local-unavailable',
  ]);
  expect(host.runBoundedChild.mock.calls[0]?.[1].invocation.assignment.kubernetes).toStrictEqual(
    expect.objectContaining({ apparmor: 'local-unavailable' }),
  );
  // The eval's sealed network setting reaches every placement.
  expect(host.place.mock.calls.map(([input]) => input.environment.network)).toStrictEqual([
    'sealed',
    'sealed',
    'sealed',
  ]);
});

test('a Connection-backed trial assignment carries the target credential variable', async () => {
  host.controllerTargetCredentials.mockImplementation((_config, _pool, scope) =>
    Promise.resolve({
      scope,
      config_sha256: configSha,
      environment: { LINEAR_API_KEY: 'target-secret' },
      candidate_env: ['LINEAR_API_KEY'],
      secrets: ['target-secret'],
      policy: [],
      egress: [],
    }),
  );
  await runControllerTrials(
    config,
    pool,
    store,
    scopes.map((scope) => ({ scope, claimedAt: 0 })),
    new AbortController().signal,
    () => Promise.resolve(),
    true,
  );

  const assignment = host.runBoundedChild.mock.calls[0]?.[1].invocation.assignment;
  expect(assignment?.environment).toStrictEqual(
    expect.objectContaining({ LINEAR_API_KEY: 'target-secret' }),
  );
  expect(assignment?.kubernetes).toStrictEqual(
    expect.objectContaining({ candidate_env: ['LINEAR_API_KEY'] }),
  );
});

test('an intentional placement denial is not a skipped launch', async () => {
  host.place.mockRejectedValueOnce(
    new ApiError(409, 'ATTEMPT_NOT_STARTABLE', 'The attempt is no longer startable.'),
  );
  host.runBoundedChild.mockImplementation(async (_config, input) => {
    const directory = input.invocation.assignment.directory;
    replies.push(
      await input.dispatch(
        JSON.stringify({
          protocol: 'controller_kubernetes_v1',
          request_id: randomUUID(),
          event: 'trial_start',
          trial_id: ordinary.trial_id,
          attempt: ordinary.attempt,
          harbor_trial_id: randomUUID(),
          harbor_directory: join(
            directory,
            'trials',
            ordinary.trial_id,
            'attempts',
            String(ordinary.attempt),
            'evidence',
            'harbor',
            `${ordinary.trial_id}__a${String(ordinary.attempt)}`,
          ),
        }),
      ),
    );
    return {
      code: 0,
      stdout: JSON.stringify(
        controllerRuntimeResultSchema.parse({
          execution_id: executionId,
          status: 'failed',
          resources,
        }),
      ),
      stderr: '',
    };
  });

  await expect(
    runControllerTrials(
      config,
      pool,
      store,
      [{ scope: ordinary, claimedAt: 0 }],
      new AbortController().signal,
      () => Promise.resolve(),
      true,
    ),
  ).resolves.toBeUndefined();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied']);
  expect(host.markTrialUncertain).not.toHaveBeenCalled();
});

test('a sibling denial leaves an unrequested member uncertain, not a skipped launch', async () => {
  host.place.mockRejectedValueOnce(
    new LinearObservationError(
      'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE',
      'The controller has no Linear read credential.',
    ),
  );
  host.runBoundedChild.mockImplementation(async (_config, input) => {
    const directory = input.invocation.assignment.directory;
    replies.push(
      await input.dispatch(
        JSON.stringify({
          protocol: 'controller_kubernetes_v1',
          request_id: randomUUID(),
          event: 'trial_start',
          trial_id: ordinary.trial_id,
          attempt: ordinary.attempt,
          harbor_trial_id: randomUUID(),
          harbor_directory: join(
            directory,
            'trials',
            ordinary.trial_id,
            'attempts',
            String(ordinary.attempt),
            'evidence',
            'harbor',
            `${ordinary.trial_id}__a${String(ordinary.attempt)}`,
          ),
        }),
      ),
    );
    return {
      code: 0,
      stdout: JSON.stringify(
        controllerRuntimeGroupResultSchema.parse({
          execution_id: executionId,
          status: 'failed',
          resources,
          attempts: [ordinary, declaring].map((scope) => ({
            trial_id: scope.trial_id,
            attempt: scope.attempt,
            status: 'failed',
          })),
        }),
      ),
      stderr: '',
    };
  });

  await expect(
    runControllerTrials(
      config,
      pool,
      store,
      [
        { scope: ordinary, claimedAt: 0 },
        { scope: declaring, claimedAt: 0 },
      ],
      new AbortController().signal,
      () => Promise.resolve(),
      true,
    ),
  ).resolves.toBeUndefined();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied']);
  expect(host.markTrialUncertain.mock.calls).toStrictEqual([[pool, declaring]]);
});

const runGroup = () =>
  runControllerTrials(
    config,
    pool,
    store,
    scopes.map((scope) => ({
      scope,
      claimedAt: scope === ordinary ? 0 : performance.now(),
    })),
    new AbortController().signal,
    () => Promise.resolve(),
    true,
  );

const stoppedTrials = () =>
  host.kubernetesControl.mock.calls
    .filter(([, request]) => request.operation === 'stop')
    .map(([, request]) => request.scope?.trial_id);

const renewalsFor = (scope: ControllerScope) =>
  host.renewTrialLease.mock.calls.filter(([, owned]) => owned === scope).length;

const holdChild = () => {
  const started = deferred();
  const exit = deferred();
  host.runBoundedChild.mockImplementation(async (_config, input) => {
    await dispatchStarts(input);
    started.resolve();
    await exit.promise;
    return completeGroup();
  });
  return { started: started.promise, finish: exit.resolve };
};

test('a transient first renewal logs and retries without stopping any member', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  host.renewTrialLease.mockImplementation((_pool, scope) =>
    scope === ordinary && renewalsFor(ordinary) === 1
      ? Promise.reject(new Error('connection reset'))
      : Promise.resolve(true),
  );
  const child = holdChild();
  const runtime = runGroup();
  await child.started;
  await vi.advanceTimersByTimeAsync(10_000);
  const stopped = stoppedTrials();
  child.finish();
  await expect(runtime).resolves.toBeUndefined();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied', 'granted', 'granted']);
  expect(renewalsFor(ordinary)).toBe(2);
  expect(renewalsFor(declaring)).toBe(2);
  expect(stopped).toStrictEqual([]);
  expect(logged.mock.calls).toStrictEqual([
    [
      JSON.stringify({
        event: 'controller_trial_lease_renewal_failed',
        trial_id: ordinary.trial_id,
        attempt: ordinary.attempt,
      }),
    ],
  ]);
});

test('a stale renewal stops only that member immediately', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  host.renewTrialLease.mockImplementation((_pool, scope) =>
    scope === ordinary && renewalsFor(ordinary) === 2
      ? Promise.reject(new ApiError(409, 'TRIAL_SCOPE_STALE', 'Controller ownership changed.'))
      : Promise.resolve(true),
  );
  const child = holdChild();
  const runtime = runGroup();
  await child.started;
  await vi.advanceTimersByTimeAsync(10_000);
  const stopped = stoppedTrials();
  child.finish();
  await expect(runtime).resolves.toBeUndefined();

  expect(stopped).toStrictEqual([ordinary.trial_id]);
  expect(renewalsFor(declaring)).toBe(2);
  expect(logged.mock.calls[0]?.[0]).toContain('controller_trial_lease_refused');
});

test('the claim deadline stops a running member during its pending first renewal', async () => {
  const setup = deferred();
  const renewal = deferred();
  host.controllerTargetCredentials.mockImplementationOnce(async (_config, _pool, scope) => {
    await setup.promise;
    return { scope, environment: {}, candidate_env: [], secrets: [], policy: [], egress: [] };
  });
  host.renewTrialLease.mockImplementation((_pool, scope) =>
    scope === ordinary ? renewal.promise.then(() => true) : Promise.resolve(true),
  );
  await vi.advanceTimersByTimeAsync(50_000); // Other claims consumed part of the window.
  const child = holdChild();
  const runtime = runGroup();
  await vi.advanceTimersByTimeAsync(40_000); // Credential setup consumed more of it.
  setup.resolve();
  await child.started;
  await vi.advanceTimersByTimeAsync(controllerTrialLeaseMs - 90_000 - 10_000 - 1);
  const beforeDeadline = stoppedTrials();
  await vi.advanceTimersByTimeAsync(1);
  const atDeadline = stoppedTrials();
  const siblingRenewals = renewalsFor(declaring);
  renewal.resolve(); // A successful late reply must not restart this heartbeat.
  await vi.advanceTimersByTimeAsync(10_000);
  child.finish();
  await expect(runtime).resolves.toBeUndefined();

  expect(beforeDeadline).toStrictEqual([]);
  expect(atDeadline).toStrictEqual([ordinary.trial_id]);
  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied', 'granted', 'granted']);
  expect(renewalsFor(ordinary)).toBe(1);
  expect(siblingRenewals).toBe(3);
  expect(renewalsFor(declaring)).toBeGreaterThan(siblingRenewals);
});

test('a placement reply after the deadline is denied and stopped while renewal is pending', async () => {
  const placing = deferred();
  const placement = deferred();
  const renewal = deferred();
  const place = host.place.getMockImplementation();
  host.place.mockImplementation(async (input) => {
    if (input.scope === ordinary) {
      placing.resolve();
      await placement.promise;
    }
    return place?.(input);
  });
  host.renewTrialLease.mockImplementation((_pool, scope) =>
    scope === ordinary ? renewal.promise.then(() => true) : Promise.resolve(true),
  );
  const runtime = runGroup();
  await placing.promise;
  await vi.advanceTimersByTimeAsync(controllerTrialLeaseMs - 10_000);
  placement.resolve();
  // Cleanup completes even though renewal has yet to reply.
  await expect(runtime).resolves.toBeUndefined();
  renewal.resolve();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied', 'denied', 'granted']);
  expect(stoppedTrials()).toStrictEqual([ordinary.trial_id, declaring.trial_id]);
  expect(renewalsFor(declaring)).toBeGreaterThan(1);
});

test('an expired claim after setup is denied before placement', async () => {
  await vi.advanceTimersByTimeAsync(controllerTrialLeaseMs);
  await expect(runGroup()).resolves.toBeUndefined();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied', 'denied', 'granted']);
  expect(host.place.mock.calls.map(([input]) => input.scope.trial_id)).toStrictEqual([
    failed.trial_id,
    declaring.trial_id,
  ]);
  expect(renewalsFor(ordinary)).toBe(0);
});

test('a runtime that closes without requesting a launch names the skipped cause', async () => {
  host.runBoundedChild.mockResolvedValue({
    code: 1,
    stdout: '',
    stderr: 'unrelated\nruntime job exited 1: KeyError: attempt_no\n',
  });
  let thrown: unknown;
  try {
    await runControllerTrials(
      config,
      pool,
      store,
      [{ scope: ordinary, claimedAt: 0 }],
      new AbortController().signal,
      () => Promise.resolve(),
      true,
    );
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof ControllerLaunchSkippedError)) {
    throw thrown;
  }
  expect({
    name: thrown.name,
    code: thrown.code,
    message: thrown.message,
    scopes: thrown.scopes,
  }).toStrictEqual({
    name: 'ControllerLaunchSkippedError',
    code: 'CONTROLLER_LAUNCH_SKIPPED',
    message:
      'The runtime finished without launching the claimed attempt: no launch was requested: runtime job exited 1: KeyError: attempt_no.',
    scopes: [ordinary],
  });
  expect(host.markTrialUncertain.mock.calls).toStrictEqual([[pool, ordinary]]);
});

test('a plan execution places the plan Secret only on Claude Code trials', async () => {
  const mixed = evalConfigSchema.parse({
    ...frozen,
    agents: [
      {
        kind: 'claude',
        model: 'claude-opus-4-7',
        auth: { kind: 'api-key', key_env: 'EXAMPLE_API_KEY' },
      },
      frozen.agents[0],
    ],
  });
  const members = [0, 1].map((index) => ({
    ...(scopes[index] ?? failed),
    trial_id: `scenario-0-coding-agent-${String(index)}-repeat-1`,
  }));
  host.readControllerWork.mockImplementation((_pool, scope) => {
    const index = scope.trial_id.includes('coding-agent-0') ? 0 : 1;
    const base = workFor(scope);
    return Promise.resolve({
      ...base,
      config: mixed,
      plan_auth: true,
      attempt: { ...base.attempt, coding_agent_index: index, repetition: 1 },
    });
  });
  host.controllerTargetCredentials.mockImplementation((_config, _pool, scope) =>
    Promise.resolve({
      scope,
      config_sha256: canonicalJson(toJsonValue(mixed)).hash,
      environment: {},
      candidate_env: [],
      secrets: [],
      policy: [],
      egress: [],
    }),
  );
  host.runBoundedChild.mockImplementation(async (_config, input) => {
    for (const scope of members) {
      await input.dispatch(
        JSON.stringify({
          protocol: 'controller_kubernetes_v1',
          request_id: randomUUID(),
          event: 'trial_start',
          trial_id: scope.trial_id,
          attempt: scope.attempt,
          harbor_trial_id: randomUUID(),
          harbor_directory: join(
            input.invocation.assignment.directory,
            'trials',
            scope.trial_id,
            'attempts',
            String(scope.attempt),
            'evidence',
            'harbor',
            `${scope.trial_id}__a${String(scope.attempt)}`,
          ),
        }),
      );
    }
    return {
      ...completeGroup(),
      stdout: JSON.stringify(
        controllerRuntimeGroupResultSchema.parse({
          execution_id: executionId,
          status: 'completed',
          resources,
          attempts: members.map((scope) => ({
            trial_id: scope.trial_id,
            attempt: scope.attempt,
            status: 'completed',
          })),
        }),
      ),
    };
  });
  await runControllerTrials(
    { ...config, LOCAL_PLAN_SECRETS: '1' },
    pool,
    store,
    members.map((scope) => ({ scope, claimedAt: 0 })),
    new AbortController().signal,
    () => Promise.resolve(),
    true,
  );

  expect(
    host.place.mock.calls.map(([input]) => [
      input.scope.trial_id,
      'plan_auth' in input.environment,
    ]),
  ).toStrictEqual([
    ['scenario-0-coding-agent-0-repeat-1', true],
    ['scenario-0-coding-agent-1-repeat-1', false],
  ]);
});
