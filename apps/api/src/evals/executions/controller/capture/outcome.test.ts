import type * as FileSystem from 'node:fs/promises';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { ZodError } from 'zod';
import { openDatabase, type Database } from '../../../../database/connection.ts';
import {
  controllerRuntimeResultSchema,
  controllerScopeSchema,
  type ControllerRuntimeResult,
  type ControllerScope,
  type KubernetesLaunchIntent,
  type SandboxIntent,
} from '@malm/eval-contracts';
import {
  controllerLaunchFactSchema,
  executionControllerConfigSchema,
  type ExecutionControllerConfig,
} from '../config.schema.ts';
import { controllerAttemptDirectory } from '../runtime.ts';
import { controllerOutcomeSchema, controllerRuntimeExitSchema } from './capture.schema.ts';
import { readCaptureOutcome } from './outcome.ts';
import { kubernetesIntentRecord, kubernetesProofRecord } from '../sandbox/kubernetes.ts';

const host = vi.hoisted(
  (): {
    recoverControllerAttempt: Mock<
      (config: ExecutionControllerConfig, pool: Database, scope: ControllerScope) => Promise<void>
    >;
    readControllerMemberCompletion: Mock<
      (
        root: string,
        scope: ControllerScope,
        launch: SandboxIntent,
      ) => Promise<{ sha256: string; result: ControllerRuntimeResult } | null>
    >;
  } => ({ recoverControllerAttempt: vi.fn(), readControllerMemberCompletion: vi.fn() }),
);

// Facts are owned by root in production; keep the real read, parse and stat, and only
// report the ownership the controller can satisfy.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FileSystem>();
  return {
    ...actual,
    open: async (path: string, flags: string | number = 'r', mode?: number) => {
      const handle = await actual.open(path, flags, mode);
      const stat = handle.stat.bind(handle);
      return Object.assign(handle, {
        stat: async () => {
          const info = await stat();
          info.uid = 0;
          return info;
        },
      });
    },
  };
});
vi.mock('../recovery.ts', () => ({
  recoverControllerAttempt: host.recoverControllerAttempt,
}));
vi.mock('../runtime/completion.ts', () => ({
  readControllerMemberCompletion: host.readControllerMemberCompletion,
}));

const controllerId = '40000000-0000-4000-8000-000000000001';
const executionId = '20000000-0000-4000-8000-000000000001';
const memberCompletionSha = 'e'.repeat(64);
const launch: KubernetesLaunchIntent = {
  protocol: 'kubernetes_attempt_v1',
  intent_id: '50000000-0000-4000-8000-000000000001',
  pod_name: 'trial-' + 'a'.repeat(32),
  namespace: 'malm-trials',
  image: 'registry.example/malm/eval/trial@sha256:' + 'b'.repeat(64),
  artifact_sha256: 'c'.repeat(64),
  pod_spec_sha256: 'd'.repeat(64),
  created_at: '2026-01-01T00:00:00.000Z',
};
const intent = kubernetesIntentRecord(launch);
const resources = {
  memory_max: '1Gi',
  swap_max: '0',
  pids_max: '64',
  cpu_max: '2',
  memory_peak: '128Mi',
};
const proof = kubernetesProofRecord({
  identity: {
    namespace: 'malm-trials',
    name: 'trial-' + 'f'.repeat(32),
    uid: 'pod-uid',
    disk_uid: 'disk-uid',
  },
  node_runtime_absent: true,
  observed_at: '2026-01-02T03:04:05.000Z',
});

let root: string;
let config: ExecutionControllerConfig;
let pool: Database;
let scope: ControllerScope;
let directory: string;

const runtimeResult = (status: 'completed' | 'failed' | 'cancelled') =>
  controllerRuntimeResultSchema.parse({ execution_id: executionId, status, resources });

const outcomeFor = (result: ControllerRuntimeResult, memberCompletionSha256?: string) =>
  controllerOutcomeSchema.parse({
    scope,
    result,
    proof,
    directory: join(directory, 'capture'),
    ...(memberCompletionSha256 === undefined
      ? {}
      : { member_completion_sha256: memberCompletionSha256 }),
  });

const unknownOutcome = () =>
  controllerOutcomeSchema.parse({
    scope,
    result: { execution_id: executionId, status: 'unknown' },
    proof,
    directory: join(directory, 'capture'),
  });

const launchFor = () =>
  controllerLaunchFactSchema.parse({
    scope,
    intent,
    operation: {
      protocol: 'controller_kubernetes_v1',
      operation: 'place',
      directory: join(directory, 'runtime'),
      context_id: launch.intent_id,
      environment: {
        kubeconfig: '/private/kubeconfig',
        namespace: 'malm-trials',
        image: launch.image,
      },
      scope,
      intent_id: launch.intent_id,
    },
  });

const writeFact = async (name: string, value: object, target = directory) => {
  await mkdir(target, { recursive: true });
  await writeFile(join(target, name), JSON.stringify(value) + '\n', { mode: 0o600 });
};

beforeEach(async () => {
  root = await mkdtemp(
    join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'malm-capture-outcome-'),
  );
  config = executionControllerConfigSchema.parse({
    CONTROLLER_STATE_DIRECTORY: root,
    CONTROLLER_ID: controllerId,
    CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
    CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/eval',
    CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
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
  pool = openDatabase(config.CONTROLLER_DATABASE_URL);
  scope = controllerScopeSchema.parse({
    org_id: '10000000-0000-4000-8000-000000000001',
    execution_id: executionId,
    trial_id: 'scenario-0-coding-agent-0-repeat-1',
    attempt: 1,
    request_id: '30000000-0000-4000-8000-000000000001',
    controller_id: controllerId,
    controller_epoch: 1,
  });
  directory = controllerAttemptDirectory(config, scope);
  host.recoverControllerAttempt.mockReset();
  host.readControllerMemberCompletion.mockReset();
  host.readControllerMemberCompletion.mockResolvedValue(null);
});

afterEach(async () => {
  await pool.$client.end();
  await rm(root, { recursive: true, force: true });
});

test('a recovered outcome without a member completion receipt is recovered again', async () => {
  const recovered = outcomeFor(runtimeResult('completed'));
  await writeFact('outcome.json', outcomeFor(runtimeResult('failed')));
  await writeFact('recovered-outcome.json', recovered);
  await writeFact(
    'runtime-exit.json',
    controllerRuntimeExitSchema.parse({ scope, code: 0, stdout: '', stderr: '' }),
  );

  await expect(readCaptureOutcome(config, pool, scope)).resolves.toStrictEqual(recovered);

  expect(host.recoverControllerAttempt).toHaveBeenCalledTimes(1);
  expect(host.recoverControllerAttempt).toHaveBeenCalledWith(config, pool, scope);
  expect(host.readControllerMemberCompletion).not.toHaveBeenCalled();
});

test('a matching member completion receipt confirms the saved outcome', async () => {
  const launch = launchFor();
  const result = runtimeResult('completed');
  const outcome = outcomeFor(result, memberCompletionSha);
  await writeFact('outcome.json', outcome);
  await writeFact('launch-intent.json', launch);
  host.readControllerMemberCompletion.mockResolvedValue({
    sha256: memberCompletionSha,
    result,
  });

  await expect(readCaptureOutcome(config, pool, scope)).resolves.toStrictEqual(outcome);

  expect(host.readControllerMemberCompletion).toHaveBeenCalledWith(directory, scope, launch.intent);
  expect(host.recoverControllerAttempt).not.toHaveBeenCalled();
});

test('a recovered outcome with a matching receipt sha is confirmed without recovery', async () => {
  const launch = launchFor();
  const result = runtimeResult('completed');
  const recovered = outcomeFor(result, memberCompletionSha);
  await writeFact('outcome.json', outcomeFor(runtimeResult('failed')));
  await writeFact('recovered-outcome.json', recovered);
  await writeFact('launch-intent.json', launch);
  host.readControllerMemberCompletion.mockResolvedValue({ sha256: memberCompletionSha, result });

  await expect(readCaptureOutcome(config, pool, scope)).resolves.toStrictEqual(recovered);

  expect(host.readControllerMemberCompletion).toHaveBeenCalledWith(directory, scope, launch.intent);
  expect(host.recoverControllerAttempt).not.toHaveBeenCalled();
});

const mismatches = [
  {
    name: 'a different completion sha',
    completion: () => ({ sha256: 'f'.repeat(64), result: runtimeResult('completed') }),
  },
  {
    name: 'a different completion result',
    completion: () => ({ sha256: memberCompletionSha, result: runtimeResult('failed') }),
  },
  { name: 'no completion receipt', completion: () => null },
];

test.each(mismatches)('rejects an outcome with $name', async ({ completion }) => {
  await writeFact('outcome.json', outcomeFor(runtimeResult('completed'), memberCompletionSha));
  await writeFact('launch-intent.json', launchFor());
  host.readControllerMemberCompletion.mockResolvedValue(completion());

  await expect(readCaptureOutcome(config, pool, scope)).rejects.toThrow(
    'Runtime outcome has no matching member completion receipt.',
  );

  expect(host.recoverControllerAttempt).not.toHaveBeenCalled();
});

test('refuses an outcome with a receipt when its launch intent is missing', async () => {
  await writeFact('outcome.json', outcomeFor(runtimeResult('completed'), memberCompletionSha));

  await expect(readCaptureOutcome(config, pool, scope)).rejects.toMatchObject({
    code: 'ENOENT',
    path: join(directory, 'launch-intent.json'),
  });

  expect(host.readControllerMemberCompletion).not.toHaveBeenCalled();
  expect(host.recoverControllerAttempt).not.toHaveBeenCalled();
});

const malformedRecoveredOutcomes = [
  {
    name: 'malformed JSON',
    error: SyntaxError,
    write: async () => {
      await writeFile(join(directory, 'recovered-outcome.json'), '{"scope":\n', { mode: 0o600 });
    },
  },
  {
    name: 'a schema mismatch',
    error: ZodError,
    write: async () => {
      await writeFact('recovered-outcome.json', {
        scope,
        result: runtimeResult('completed'),
        directory: join(directory, 'capture'),
      });
    },
  },
];

test.each(malformedRecoveredOutcomes)(
  'refuses $name in a recovered outcome instead of using the saved outcome',
  async ({ error, write }) => {
    await writeFact('outcome.json', unknownOutcome());
    await write();

    await expect(readCaptureOutcome(config, pool, scope)).rejects.toBeInstanceOf(error);

    expect(host.recoverControllerAttempt).not.toHaveBeenCalled();
  },
);

test('an unknown status is returned without recovery', async () => {
  const outcome = unknownOutcome();
  await writeFact('outcome.json', outcome);

  await expect(readCaptureOutcome(config, pool, scope)).resolves.toStrictEqual(outcome);

  expect(host.recoverControllerAttempt).not.toHaveBeenCalled();
});

const confirmations = [
  {
    name: 'a zero exit',
    result: () => runtimeResult('completed'),
    exit: { code: 0 },
  },
  {
    name: 'a matching member status',
    result: () => runtimeResult('failed'),
    exit: { code: 1, member_status: 'failed' },
  },
];

test.each(confirmations)(
  'trusts the saved status when the runtime exit confirms it ($name)',
  async ({ result, exit }) => {
    const outcome = outcomeFor(result());
    await writeFact('outcome.json', outcome);
    await writeFact(
      'runtime-exit.json',
      controllerRuntimeExitSchema.parse({ scope, stdout: '', stderr: '', ...exit }),
    );

    await expect(readCaptureOutcome(config, pool, scope)).resolves.toStrictEqual(outcome);

    expect(host.recoverControllerAttempt).not.toHaveBeenCalled();
  },
);

const contradictions = [
  { name: 'missing', exit: undefined },
  { name: 'an exit of one for completed', exit: { code: 1 } },
  { name: 'a mismatched member status', exit: { code: 0, member_status: 'failed' } },
];

test.each(contradictions)('recovers when the runtime exit is $name', async ({ exit }) => {
  const outcome = outcomeFor(runtimeResult('completed'));
  const recovered = outcomeFor(runtimeResult('failed'));
  await writeFact('outcome.json', outcome);
  if (exit) {
    await writeFact(
      'runtime-exit.json',
      controllerRuntimeExitSchema.parse({ scope, stdout: '', stderr: '', ...exit }),
    );
  }
  host.recoverControllerAttempt.mockImplementation(
    async (
      recoveryConfig: ExecutionControllerConfig,
      _pool: Database,
      recoveryScope: ControllerScope,
    ) => {
      await writeFact(
        'recovered-outcome.json',
        recovered,
        controllerAttemptDirectory(recoveryConfig, recoveryScope),
      );
    },
  );

  await expect(readCaptureOutcome(config, pool, scope)).resolves.toStrictEqual(recovered);

  expect(host.recoverControllerAttempt).toHaveBeenCalledTimes(1);
  expect(host.recoverControllerAttempt).toHaveBeenCalledWith(config, pool, scope);
});

test('refuses when recovery writes no recovered outcome', async () => {
  await writeFact('outcome.json', outcomeFor(runtimeResult('completed')));

  await expect(readCaptureOutcome(config, pool, scope)).rejects.toMatchObject({
    code: 'ENOENT',
    path: join(directory, 'recovered-outcome.json'),
  });

  expect(host.recoverControllerAttempt).toHaveBeenCalledTimes(1);
  expect(host.recoverControllerAttempt).toHaveBeenCalledWith(config, pool, scope);
});

test('rejects when neither an outcome nor a recovered outcome exists', async () => {
  await expect(readCaptureOutcome(config, pool, scope)).rejects.toMatchObject({ code: 'ENOENT' });

  expect(host.recoverControllerAttempt).not.toHaveBeenCalled();
});
