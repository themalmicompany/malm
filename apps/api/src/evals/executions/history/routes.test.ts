import { ApiError, apiErrorResponseSchema } from '@malm/contracts';
import { openDatabase } from '../../../database/connection.ts';
import type { Transaction } from '../../../database/connection.ts';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { buildServers } from '../../../server.ts';
import { unusedBuiltIn } from '../../../auth/built-in/unused.fixture.ts';
import { tenantClient } from '../../../database/tenant-client.fixture.ts';

const mocks = vi.hoisted(() => ({
  checkRuntimeRole: vi.fn(),
  inOrganization: vi.fn(),
  readExecutionEvaluationId: vi.fn(),
  listTrialAttempts: vi.fn(),
  readTrialAttempt: vi.fn(),
  readTrialGrades: vi.fn(),
  readTrialGrade: vi.fn(),
}));

vi.mock('../../../database/client.ts', () => ({
  checkRuntimeRole: mocks.checkRuntimeRole,
  inOrganization: mocks.inOrganization,
}));
vi.mock('../records.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  readExecutionEvaluationId: mocks.readExecutionEvaluationId,
}));
vi.mock('./attempts.ts', () => ({
  listTrialAttempts: mocks.listTrialAttempts,
  readTrialAttempt: mocks.readTrialAttempt,
}));
vi.mock('./grades.ts', () => ({
  readTrialGrades: mocks.readTrialGrades,
  readTrialGrade: mocks.readTrialGrade,
}));

const org = '20000000-0000-4000-8000-000000000001';
const otherOrg = '20000000-0000-4000-8000-000000000009';
const evaluation = '20000000-0000-4000-8000-000000000002';
const execution = '20000000-0000-4000-8000-000000000003';
const requestId = '20000000-0000-4000-8000-000000000004';
const gradeId = '20000000-0000-4000-8000-000000000005';
const trial = 's0-a1-r2';
const iso = '2026-01-01T00:00:00.000Z';
const organization = { id: org, status: 'active' as const };
const attemptSummary = {
  attempt: 1,
  request_id: requestId,
  status: 'completed' as const,
  checkpoint: null,
  created_at: iso,
  updated_at: iso,
  released_at: null,
};
const gradeSummary = {
  revision: 2,
  request_id: requestId,
  grade_id: gradeId,
  baseline_sha256: 'a'.repeat(64),
  status: 'completed' as const,
  created_at: iso,
  checkpoint: null,
};
const base = `/v1/orgs/${org}/executions/${execution}/trials/${trial}/attempts`;
const headers = { authorization: 'Bearer malm_fixture-key' };

const pool = openDatabase('postgresql://unused:unused@127.0.0.1:1/unused');
let servers: Awaited<ReturnType<typeof buildServers>>;

beforeAll(async () => {
  mocks.checkRuntimeRole.mockResolvedValue(undefined);
  mocks.inOrganization.mockImplementation(
    (
      _pool: unknown,
      _principal: unknown,
      work: (client: Transaction, tenant: typeof organization) => Promise<unknown>,
    ) => work(tenantClient(), organization),
  );
  servers = await buildServers({
    ...unusedBuiltIn,
    pool,
    verifyBuiltInApiKey: () =>
      Promise.resolve({
        actor: { kind: 'api-key', id: 'fixture-key' },
        org_id: org,
      }),
  });
});

afterAll(async () => {
  await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
  await servers.telemetry.shutdown();
  await pool.$client.end();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readExecutionEvaluationId.mockResolvedValue(evaluation);
  mocks.readTrialAttempt.mockResolvedValue(attemptSummary);
  mocks.readTrialGrade.mockResolvedValue(gradeSummary);
});

test('one attempt is read by its attempt number', async () => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${base}/1`,
    headers,
  });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual(attemptSummary);
  expect(mocks.readTrialAttempt).toHaveBeenCalledWith(
    tenantClient(),
    org,
    evaluation,
    execution,
    trial,
    1,
  );
});

test('one grade is read by its grade id', async () => {
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${base}/1/grades/${gradeId}`,
    headers,
  });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual(gradeSummary);
  expect(mocks.readTrialGrade).toHaveBeenCalledWith(
    tenantClient(),
    org,
    evaluation,
    execution,
    trial,
    1,
    gradeId,
  );
});

test('another organization cannot read an attempt or grade by id', async () => {
  for (const url of [`${base}/1`, `${base}/1/grades/${gradeId}`]) {
    const response = await servers.publicApi.inject({
      method: 'GET',
      url: url.replace(`/v1/orgs/${org}/`, `/v1/orgs/${otherOrg}/`),
      headers,
    });
    expect(response.statusCode).toBe(404);
    expect(apiErrorResponseSchema.parse(response.json()).error.code).toBe('NOT_FOUND');
  }
  expect(mocks.readTrialAttempt).not.toHaveBeenCalled();
  expect(mocks.readTrialGrade).not.toHaveBeenCalled();
});

test('an execution outside the evaluation is not found', async () => {
  mocks.readExecutionEvaluationId.mockRejectedValue(
    new ApiError(404, 'NOT_FOUND', 'Execution not found.'),
  );
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${base}/1`,
    headers,
  });

  expect(response.statusCode).toBe(404);
  expect(mocks.readTrialAttempt).not.toHaveBeenCalled();
});
