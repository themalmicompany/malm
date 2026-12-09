import type * as Account from '../../account.ts';
import type * as Access from '../execution/access.ts';
import type * as PlanSecret from './plan-secret.ts';
import { beforeEach, expect, test, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  account: vi.fn(),
  read: vi.fn(),
  cancel: vi.fn(),
  record: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('../../account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: boundary.account,
  accountArguments: () => [],
}));
vi.mock('../execution/access.ts', async (original) => ({
  ...(await original<typeof Access>()),
  readExecution: boundary.read,
  cancelExecution: boundary.cancel,
  executionReadError: (error: Error) => error,
}));
vi.mock('./plan-secret.ts', async (original) => ({
  ...(await original<typeof PlanSecret>()),
  readPlanSecretRecord: boundary.record,
  deleteRecordedPlanSecret: boundary.remove,
}));

import { watchExecution } from '../execution/watch.ts';

const org = '20000000-0000-4000-8000-000000000001';
const evaluation = '20000000-0000-4000-8000-000000000002';
const execution = '20000000-0000-4000-8000-000000000003';
const account = { profile: 'local', allowLoopbackHttp: false };
const record = {
  schema_version: 1 as const,
  execution_id: execution,
  evaluation_id: evaluation,
  org_id: org,
};

beforeEach(() => {
  vi.clearAllMocks();
  boundary.account.mockResolvedValue({
    origin: 'https://fixture.invalid',
    profile: 'local',
    identity: { organization: { id: org } },
  });
  boundary.record.mockResolvedValue(record);
});

test('watch deletes the plan Secret once it sees a terminal state', async () => {
  boundary.read.mockResolvedValue({
    status: 'failed',
    execution_id: execution,
    evaluation_id: evaluation,
    selected_trials: [],
    cancel_requested_at: null,
    work_request: { request_id: execution, action: 'execute', action_revision: 1 },
  });
  boundary.remove.mockResolvedValue(true);

  await watchExecution(account, { evaluation, execution, once: true });

  expect(boundary.remove).toHaveBeenCalledWith(account, execution);
});

test('an interrupt cancels the execution before deleting its plan Secret', async () => {
  boundary.cancel.mockResolvedValue({});
  boundary.remove.mockResolvedValue(true);
  const controller = new AbortController();
  controller.abort();

  await watchExecution(account, { evaluation, execution }, { signal: controller.signal });

  expect(boundary.cancel).toHaveBeenCalledTimes(1);
  expect(boundary.remove).toHaveBeenCalledTimes(1);
  expect(boundary.cancel.mock.invocationCallOrder[0]).toBeLessThan(
    boundary.remove.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
  );
});
