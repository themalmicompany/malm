import Fastify from 'fastify';
import { organizationSchema } from '@malm/contracts';
import { executionSubmissionSchema } from '@malm/eval-contracts';
import { expect, test, vi } from 'vitest';

const records = vi.hoisted(() => ({ readExecutionEvaluationId: vi.fn() }));
vi.mock('../records.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  readExecutionEvaluationId: records.readExecutionEvaluationId,
}));
import { createObjectStore } from '@malm/object-storage';
import { executionRoutes } from './routes.ts';
import { tenantClient } from '../../../database/tenant-client.fixture.ts';

const service = vi.hoisted(() => ({
  cancelExecution: vi.fn(),
  previewExecution: vi.fn(),
  readExecution: vi.fn(),
  submitExecution: vi.fn(),
}));
vi.mock('../service.ts', () => service);
vi.mock('../submission.ts', () => ({
  submitExecution: service.submitExecution,
}));

const org = '20000000-0000-4000-8000-000000000001';
const evaluation = '20000000-0000-4000-8000-000000000002';
const execution = '20000000-0000-4000-8000-000000000003';
const organization = organizationSchema.parse({
  id: org,
  status: 'active',
});
const store = createObjectStore({
  endpoint: 'http://127.0.0.1:9000',
  region: 'fixture',
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
});

test('a submission carries only the plan names and rejects a credential field', () => {
  const body = {
    evaluation_id: evaluation,
    request_id: '20000000-0000-4000-8000-000000000004',
    expected_revision: 1,
    input_sha256: 'a'.repeat(64),
    auth: { plans: ['claude-plan', 'chatgpt-plan'] },
  };
  expect(executionSubmissionSchema.safeParse(body).success).toStrictEqual(true);
  // The parsed request is byte-for-byte the accepted body: no credential field
  // or derived Secret name is added anywhere in the submission contract.
  expect(executionSubmissionSchema.parse(body)).toStrictEqual(body);
  for (const auth of [
    { plans: ['claude-plan'], token: 'fake-setup-token' },
    { plans: ['chatgpt-plan'], access_token: 'fake-access-token' },
    { plans: ['claude-plan'], secret_name: 'malm-plan-other' },
    { plans: [] },
    { plans: ['chatgpt-plan', 'chatgpt-plan'] },
    { plans: ['openai-plan'] },
  ]) {
    expect(executionSubmissionSchema.safeParse({ ...body, auth }).success).toStrictEqual(false);
  }
});

test('the submission route forwards the plan Secret setting', async () => {
  const api = Fastify();
  executionRoutes(api, {
    withTenant: (_request, work) =>
      work(tenantClient(), organization, { kind: 'api-key', id: 'fixture-key' }),
    store,
    bucket: 'fixture-bucket',
    options: { localPlanSecrets: true },
  });
  await api.ready();
  service.submitExecution.mockResolvedValue({});
  try {
    const response = await api.inject({
      method: 'POST',
      url: `/v1/orgs/${org}/executions`,
      payload: {
        evaluation_id: evaluation,
        request_id: '20000000-0000-4000-8000-000000000004',
        expected_revision: 1,
        input_sha256: 'a'.repeat(64),
        auth: { plans: ['claude-plan'] },
      },
    });
    expect(response.statusCode).toBe(202);
    expect(service.submitExecution).toHaveBeenLastCalledWith(
      expect.objectContaining({ options: { localPlanSecrets: true } }),
    );
  } finally {
    await api.close();
  }
});
test('the single-execution route forwards each opt-in header independently', async () => {
  records.readExecutionEvaluationId.mockResolvedValue(evaluation);
  const api = Fastify();
  executionRoutes(api, {
    withTenant: (_request, work) =>
      work(tenantClient(), organization, { kind: 'api-key', id: 'fixture-key' }),
    store,
    bucket: 'fixture-bucket',
  });
  await api.ready();
  service.readExecution.mockResolvedValue({});
  try {
    for (const [headers, expected] of [
      [{}, { includeWait: false, includeStatus: false }],
      [{ 'malm-execution-wait': '1' }, { includeWait: true, includeStatus: false }],
      [{ 'malm-execution-status': '1' }, { includeWait: false, includeStatus: true }],
      [
        { 'malm-execution-wait': '1', 'malm-execution-status': '1' },
        { includeWait: true, includeStatus: true },
      ],
    ] as const) {
      const response = await api.inject({
        method: 'GET',
        url: `/v1/orgs/${org}/executions/${execution}`,
        headers,
      });
      expect(response.statusCode).toBe(200);
      expect(service.readExecution.mock.calls.at(-1)?.[2]).toStrictEqual({
        params: { orgId: org, evaluationId: evaluation, executionId: execution },
        ...expected,
      });
    }
  } finally {
    await api.close();
  }
});
