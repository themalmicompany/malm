import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Account from '../../account.ts';
import type * as Access from '../execution/access.ts';
import type * as PlanSecret from './plan-secret.ts';
import type * as Definition from '../setup/definition.ts';
import type * as Client from '../../client.ts';
import type { ServerState } from '../../../server/server.schema.ts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { executionSubmissionSchema } from '@malm/eval-contracts';

const boundary = vi.hoisted(() => ({
  account: vi.fn(),
  request: vi.fn(),
  read: vi.fn(),
  definition: vi.fn(),
  token: vi.fn(),
  create: vi.fn(),
  remove: vi.fn(),
  cancel: vi.fn(),
}));

// The fake API echoes the submitted request ID, as the real one does.
const submittedRequestId = () => {
  const options: unknown = boundary.request.mock.lastCall?.[4];
  const json: unknown =
    typeof options === 'object' && options !== null && 'json' in options ? options.json : undefined;
  return executionSubmissionSchema.parse(json).request_id;
};

vi.mock('../../account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: boundary.account,
  accountArguments: () => [],
}));
vi.mock('../setup/definition.ts', async (original) => ({
  ...(await original<typeof Definition>()),
  readDefinition: boundary.definition,
  scopeFor: () => ({
    origin: 'https://fixture.invalid',
    profile: 'local',
    organization_id: org,
  }),
  evaluationPath: () => '/v1/fixture',
  jsonHash: () => 'a'.repeat(64),
}));
vi.mock('../../client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  requestApiJson: boundary.request,
  readApiJson: boundary.read,
}));
vi.mock('../../../claude-plan/container-token.ts', () => ({
  readClaudeContainerTokenForRun: boundary.token,
}));
vi.mock('./plan-secret.ts', async (original) => ({
  ...(await original<typeof PlanSecret>()),
  createPlanSecret: boundary.create,
  deletePlanSecret: boundary.remove,
}));
vi.mock('../execution/access.ts', async (original) => ({
  ...(await original<typeof Access>()),
  cancelExecution: boundary.cancel,
}));

import { executeEvaluation } from './execute.ts';
import { readPlanSecretRecord } from './plan-secret.ts';
import { writeServerState } from '../../../server/state.ts';

const evaluation = '00000000-0000-4000-8000-000000000001';
const execution = '00000000-0000-4000-8000-000000000002';
const org = '00000000-0000-4000-8000-000000000003';
const account = { profile: 'local', allowLoopbackHttp: false };

let home: string;

const serverState = (): ServerState => ({
  schema_version: 2,
  runtime: 'k3d',
  cluster: 'malm',
  registry: 'malm-registry',
  registry_created: false,
  status: 'ready',
  port: 3100,
  origin: 'http://127.0.0.1:3100',
  profile: 'local',
});

const deployment = JSON.stringify({
  spec: {
    template: {
      spec: {
        containers: [{ env: [{ name: 'CONTROLLER_NAMESPACE', value: 'malm-trials' }] }],
      },
    },
  },
});

const run = (argv: string[]) =>
  Promise.resolve({
    code: 0,
    // The plan is added: its cluster Secret exists.
    stdout: argv.includes('deployment')
      ? deployment
      : argv.includes('malm-claude-plan')
        ? 'secret/malm-claude-plan\n'
        : '',
    stderr: '',
  });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'malm-plan-create-'));
  vi.stubEnv('MALM_HOME', home);
  vi.clearAllMocks();
  await writeServerState(serverState());
  boundary.account.mockResolvedValue({
    origin: 'https://fixture.invalid',
    key: 'org-key',
    profile: 'local',
    identity: { organization: { id: org } },
  });
  boundary.definition.mockResolvedValue({
    revision: 7,
    config: {
      agents: [
        { kind: 'claude', model: 'claude-sonnet-5-5', auth: { kind: 'api-key', key_env: 'K' } },
      ],
    },
  });
  boundary.read.mockResolvedValue({
    key: 'inputs',
    sha256: 'a'.repeat(64),
    bytes: 1,
    revision: 7,
  });
  boundary.request.mockImplementation(() =>
    Promise.resolve({
      id: execution,
      org_id: org,
      evaluation_id: evaluation,
      input_manifest: { sha256: 'a'.repeat(64), revision: 7 },
      work_request: {
        request_id: submittedRequestId(),
        request_hash: 'a'.repeat(64),
        action: 'execute',
        action_revision: 1,
      },
    }),
  );
  boundary.token.mockResolvedValue(`sk-ant-oat01-${'a'.repeat(80)}-plan-token-sentinel`);
  boundary.create.mockRejectedValue(new Error('create failed'));
  boundary.cancel.mockResolvedValue({});
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

test('a failed Secret create removes the local record once its delete succeeds', async () => {
  boundary.remove.mockResolvedValue(true);
  const error = await executeEvaluation(account, { evaluation }, { run }).catch(
    (value: unknown) => value,
  );
  expect(error).toMatchObject({
    code: 'AI_PROVIDER_SECRET_FAILED',
    hint: 'The execution was cancelled and its Secret removed. Check the cluster connection, then submit again with the same account and plan profile.',
  });
  expect(boundary.cancel).toHaveBeenCalledTimes(1);
  expect(await readPlanSecretRecord(execution)).toBeUndefined();
});

test('a failed cleanup keeps the record so a later sweep retries', async () => {
  boundary.remove.mockResolvedValue(false);
  const error = await executeEvaluation(account, { evaluation }, { run }).catch(
    (value: unknown) => value,
  );
  expect(error).toMatchObject({
    code: 'AI_PROVIDER_SECRET_FAILED',
    hint: 'The execution was cancelled but its Secret may remain; a later malm eval command retries the removal. Check the cluster connection, then submit again with the same account and plan profile.',
  });
  expect(boundary.cancel).toHaveBeenCalledTimes(1);
  expect(await readPlanSecretRecord(execution)).toStrictEqual({
    schema_version: 1,
    execution_id: execution,
    evaluation_id: evaluation,
    org_id: org,
  });
});

test('an unconfirmed cancellation never claims the execution stopped', async () => {
  boundary.remove.mockResolvedValue(true);
  boundary.cancel.mockRejectedValue(new Error('cancel failed'));
  const error = await executeEvaluation(account, { evaluation }, { run }).catch(
    (value: unknown) => value,
  );
  expect(error).toMatchObject({
    code: 'AI_PROVIDER_SECRET_FAILED',
    hint: `Cancellation was not confirmed, so the execution may still run. Cancel it with malm execution cancel --evaluation ${evaluation} --execution ${execution}, then submit again with the same account and plan profile.`,
  });
  expect(boundary.cancel).toHaveBeenCalledTimes(1);
  expect(await readPlanSecretRecord(execution)).toBeUndefined();
});
