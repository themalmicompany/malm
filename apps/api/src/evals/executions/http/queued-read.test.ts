import Fastify from 'fastify';
import { organizationSchema } from '@malm/contracts';
import { openDatabase, type Transaction } from '../../../database/connection.ts';
import { kubernetesStatusExecutionSchema } from '../history/status.schema.ts';
import { createObjectStore } from '@malm/object-storage';
import { NodePgSession, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, expect, test, vi } from 'vitest';

const records = vi.hoisted(() => ({
  readExecutionEvaluationId: vi.fn(),
  readExecutionRow: vi.fn(),
}));
vi.mock('../records.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  readExecutionEvaluationId: records.readExecutionEvaluationId,
  readExecutionRow: records.readExecutionRow,
}));
import { executionRoutes } from './routes.ts';

const org = '20000000-0000-4000-8000-000000000001';
const evaluation = '20000000-0000-4000-8000-000000000002';
const execution = '20000000-0000-4000-8000-000000000003';
const request = '20000000-0000-4000-8000-000000000004';
const organization = organizationSchema.parse({ id: org, status: 'active' });
const store = createObjectStore({
  endpoint: 'http://127.0.0.1:9000',
  region: 'fixture',
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
});
// An unconnected transaction keeps the query boundary real; each read is stubbed below.
const pool = openDatabase('postgresql://fixture@127.0.0.1:1/malm');
const dialect = new PgDialect();
const client: Transaction = new NodePgTransaction(
  dialect,
  new NodePgSession(pool.$client, dialect, undefined),
  undefined,
);
afterAll(async () => {
  await pool.$client.end();
});
const rows = (result: Record<string, unknown>[]) => ({
  command: 'SELECT',
  rowCount: result.length,
  oid: 0,
  rows: result,
  fields: [],
});

const queued = kubernetesStatusExecutionSchema.parse({
  id: execution,
  org_id: org,
  evaluation_id: evaluation,
  status: 'queued',
  cancel_requested_at: null,
  selected_trials: [],
  work_request: {
    request_id: request,
    request_hash: 'f'.repeat(64),
    action_revision: 1,
    state: 'queued',
    requested_by: { kind: 'api-key', id: 'fixture-key' },
    requested_at: '2026-01-01T00:00:00.000Z',
    action: 'execute',
  },
});

test('the status watch reads a queued execution before the controller observes it', async () => {
  records.readExecutionEvaluationId.mockResolvedValue(evaluation);
  records.readExecutionRow.mockResolvedValue(queued);
  vi.spyOn(client, 'execute')
    .mockResolvedValueOnce(
      rows([
        {
          counts: {
            total: 0,
            queued: 0,
            preparing: 0,
            running: 0,
            finalizing: 0,
            stopping: 0,
            completed: 0,
            failed: 0,
            cancelled: 0,
            unknown: 0,
            retained: 0,
          },
          wait_missing: '0',
          wait_capture: '0',
          wait_release: '0',
        },
      ]),
    )
    .mockResolvedValueOnce(rows([]))
    .mockResolvedValueOnce(rows([]))
    // The controller has not written its first execution_states row yet.
    .mockResolvedValueOnce(rows([]));
  const api = Fastify();
  executionRoutes(api, {
    withTenant: (_request, work) =>
      work(client, organization, {
        kind: 'api-key',
        id: 'fixture-key',
      }),
    store,
    bucket: 'fixture-bucket',
  });
  await api.ready();
  try {
    const response = await api.inject({
      method: 'GET',
      url: `/v1/orgs/${org}/executions/${execution}`,
      headers: { 'malm-execution-wait': '1', 'malm-execution-status': '1' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      progress: { total: number; queued: number };
      kubernetes_status: { stage: string; observed_at: string | null; total: number };
    }>();
    expect(body.progress).toMatchObject({ total: 0, queued: 0 });
    expect(body.kubernetes_status).toMatchObject({
      stage: 'queued',
      observed_at: null,
      total: 0,
    });
  } finally {
    await api.close();
  }
});
