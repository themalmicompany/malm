import { randomUUID } from 'node:crypto';
import { openDatabase } from './database/connection.ts';
import type { Transaction } from './database/connection.ts';
import { canonicalJson, toJsonValue, type Organization } from '@malm/contracts';
import { evaluationResultsArtifactSchema, publishReportSchema } from '@malm/eval-contracts';
import { createObjectStore } from '@malm/object-storage';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { buildServers } from './server.ts';
import { unusedBuiltIn } from './auth/built-in/unused.fixture.ts';
import { tenantClient } from './database/tenant-client.fixture.ts';

const mocks = vi.hoisted(() => ({
  checkRuntimeRole: vi.fn(),
  inOrganization: vi.fn(),
  admitPublication: vi.fn(),
  createInputPlan: vi.fn(),
  readExecutionEvaluationId: vi.fn(),
}));

vi.mock('./database/client.ts', () => ({
  checkRuntimeRole: mocks.checkRuntimeRole,
  inOrganization: mocks.inOrganization,
}));
vi.mock('./evals/publication/service.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  admitPublication: mocks.admitPublication,
}));
vi.mock('./evals/executions/records.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  readExecutionEvaluationId: mocks.readExecutionEvaluationId,
}));
vi.mock('./evals/inputs/service.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  createInputPlan: mocks.createInputPlan,
}));

const org = '20000000-0000-4000-8000-000000000001';
const evaluation = '20000000-0000-4000-8000-000000000002';
const execution = '20000000-0000-4000-8000-000000000003';
const bucket = 'private-bucket';
const publicationBucket = 'publication-bucket';
const organization: Organization = {
  id: org,
  status: 'active',
};
const store = createObjectStore({
  endpoint: 'http://127.0.0.1:9000',
  region: 'fixture',
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readExecutionEvaluationId.mockResolvedValue(evaluation);
});

const servers = async () => {
  mocks.inOrganization.mockImplementation(
    (
      _pool: unknown,
      _principal: unknown,
      work: (client: Transaction, tenant: Organization) => Promise<unknown>,
    ) => work(tenantClient(), organization),
  );
  const pool = openDatabase('postgresql://unused:unused@127.0.0.1:1/unused');
  const verifyBuiltInApiKey = vi.fn(() =>
    Promise.resolve({
      actor: { kind: 'api-key' as const, id: 'key_builtin' },
      org_id: organization.id,
    }),
  );
  const app = await buildServers({
    ...unusedBuiltIn,
    pool,
    verifyBuiltInApiKey,
    storage: { store, bucket },
    publication: { bucket: publicationBucket },
  });
  onTestFinished(async () => {
    await Promise.all([app.publicApi.close(), app.privateApi.close()]);
    await app.telemetry.shutdown();
    await pool.$client.end();
  });
  return app;
};

/** A minimal, schema-valid report approval, padded near the 1 MiB default via one finding. */
const reportApproval = (padBytes = 0) => {
  const results = evaluationResultsArtifactSchema.parse({
    schema_version: '0.4.0',
    generated_at: '2026-11-26T00:00:00.000Z',
    evaluation_id: evaluation,
    execution: {
      execution_id: execution,
      company: {
        id: 'inventory',
        name: 'Inventory, Inc.',
        product: { id: 'inventory-mcp', name: 'Inventory MCP' },
      },
      status: 'completed',
      created_at: '2026-11-26T00:00:00.000Z',
      finished_at: '2026-11-26T00:01:00.000Z',
      failure: null,
      finalization_errors: [],
      grading_errors: [],
      interface: 'mcp',
      candidate: { kind: 'mcp-http', name: 'inventory' },
      summary: {
        passed: 1,
        failed: 0,
        ungradable: 0,
        errors: 0,
        not_graded: 0,
        total: 1,
        graded: 1,
        pass_rate: 100,
        coverage: 100,
      },
      coding_agents: [],
      scenarios: [{ id: 'scenario-0', task: 'List items.' }],
      trials: [
        {
          trial_id: 'trial-0',
          attempt: 1,
          scenario_id: 'scenario-0',
          repetition: 1,
          execution_status: 'completed',
          coding_agent: 'codex',
          model: 'model-a',
          auth_method: 'api-key',
          result: 'passed',
          grade_status: 'available',
          trace: { status: 'unavailable' },
          findings: [
            { requirement_id: 'output', verdict: 'pass', explanation: 'a'.repeat(padBytes) },
          ],
          reviews: [],
          limitations: [],
          feedback: null,
        },
      ],
    },
    report: 'report.html',
  });
  const projection = { title: 'Inventory evaluation', summary: 'A reviewed report.', results };
  const files = [
    {
      name: 'results.json',
      path: 'results/revisions/r1/results.json',
      bytes: 0,
      sha256: '0'.repeat(64),
    },
  ];
  return publishReportSchema.parse({
    request_id: randomUUID(),
    expected_publication_request_id: null,
    public_slug: 'report-fixture',
    source_sha256: '0'.repeat(64),
    approved_content_sha256: canonicalJson(toJsonValue({ projection, files })).hash,
    is_reviewed: true,
    projection,
    files,
  });
};

/** A valid input plan whose serialized body lands just under the 1 MiB default. */
const boundaryInputPlan = () => {
  const files = Array.from({ length: 3200 }, (_, index) => ({
    path: `f${'x'.repeat(200)}${String(index).padStart(4, '0')}`,
    bytes: 0,
    sha256: '0'.repeat(64),
  }));
  return { expected_revision: 1, files };
};

test('a report publish body over 1 MiB is refused before parsing', async () => {
  const { publicApi } = await servers();
  const response = await publicApi.inject({
    method: 'POST',
    url: `/v1/orgs/${org}/publications`,
    headers: { 'content-type': 'application/json', authorization: 'Bearer malm_fixture' },
    payload: JSON.stringify({ padding: 'a'.repeat(2 * 1024 ** 2) }),
  });
  expect({
    status: response.statusCode,
    code: response.json<{ error: { code: string } }>().error.code,
  }).toStrictEqual({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
  expect(mocks.admitPublication).not.toHaveBeenCalled();
});

test('an input plan body over 1 MiB is refused before parsing', async () => {
  const { publicApi } = await servers();
  const response = await publicApi.inject({
    method: 'POST',
    url: `/v1/orgs/${org}/evaluations/${evaluation}/uploads`,
    headers: { 'content-type': 'application/json', authorization: 'Bearer malm_fixture' },
    payload: JSON.stringify({ padding: 'a'.repeat(2 * 1024 ** 2) }),
  });
  expect({
    status: response.statusCode,
    code: response.json<{ error: { code: string } }>().error.code,
  }).toStrictEqual({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
  expect(mocks.createInputPlan).not.toHaveBeenCalled();
});

test('a report approval just under 1 MiB is admitted, not refused', async () => {
  mocks.admitPublication.mockResolvedValue({ request_id: 'admitted-request', phase: 'pending' });
  const { publicApi } = await servers();
  const approval = reportApproval(900_000);
  const bytes = Buffer.byteLength(JSON.stringify(approval));
  expect(bytes).toBeGreaterThan(512 * 1024);
  expect(bytes).toBeLessThan(1024 ** 2);

  const response = await publicApi.inject({
    method: 'POST',
    url: `/v1/orgs/${org}/publications`,
    headers: { 'content-type': 'application/json', authorization: 'Bearer malm_fixture' },
    payload: JSON.stringify({ subject_kind: 'execution', subject_id: execution, ...approval }),
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual({ request_id: 'admitted-request', phase: 'pending' });
  expect(mocks.admitPublication).toHaveBeenCalledTimes(1);
});

test('an input plan just under 1 MiB is admitted, not refused', async () => {
  mocks.createInputPlan.mockResolvedValue({ id: 'plan-fixture' });
  const { publicApi } = await servers();
  const plan = boundaryInputPlan();
  const bytes = Buffer.byteLength(JSON.stringify(plan));
  expect(bytes).toBeGreaterThan(512 * 1024);
  expect(bytes).toBeLessThan(1024 ** 2);

  const response = await publicApi.inject({
    method: 'POST',
    url: `/v1/orgs/${org}/evaluations/${evaluation}/uploads`,
    headers: { 'content-type': 'application/json', authorization: 'Bearer malm_fixture' },
    payload: JSON.stringify(plan),
  });
  expect(response.statusCode).toBe(201);
  expect(response.json()).toStrictEqual({ id: 'plan-fixture' });
  expect(mocks.createInputPlan).toHaveBeenCalledTimes(1);
});
