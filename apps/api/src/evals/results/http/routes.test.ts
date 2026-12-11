import { Readable } from 'node:stream';
import { ApiError, apiErrorResponseSchema } from '@malm/contracts';
import { openDatabase } from '../../../database/connection.ts';
import type { Transaction } from '../../../database/connection.ts';
import type * as ControllerService from '../controller.ts';
import type * as ControllerExecutionService from '../controller-execution.ts';
import type * as ControllerSavedService from '../controller-saved.ts';
import { createObjectStore } from '@malm/object-storage';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { buildServers } from '../../../server.ts';
import { unusedBuiltIn } from '../../../auth/built-in/unused.fixture.ts';
import { tenantClient } from '../../../database/tenant-client.fixture.ts';

const mocks = vi.hoisted(() => ({
  checkRuntimeRole: vi.fn(),
  inOrganization: vi.fn(),
  readControllerExecutionResultRow: vi.fn(),
  readControllerExecutionCheckpoint: vi.fn(),
  readControllerResultPage: vi.fn(),
  readControllerResultRow: vi.fn(),
  readControllerResultCheckpoint: vi.fn(),
  readControllerSavedResultRow: vi.fn(),
  readControllerSavedCheckpoint: vi.fn(),
  readExecutionEvaluationId: vi.fn(),
}));

vi.mock('../../../database/client.ts', () => ({
  checkRuntimeRole: mocks.checkRuntimeRole,
  inOrganization: mocks.inOrganization,
}));
vi.mock('../controller-execution.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ControllerExecutionService>()),
  readControllerExecutionResultRow: mocks.readControllerExecutionResultRow,
  readControllerExecutionCheckpoint: mocks.readControllerExecutionCheckpoint,
  readControllerResultPage: mocks.readControllerResultPage,
}));
vi.mock('../controller-saved.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ControllerSavedService>()),
  readControllerSavedResultRow: mocks.readControllerSavedResultRow,
  readControllerSavedCheckpoint: mocks.readControllerSavedCheckpoint,
}));
vi.mock('../controller.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ControllerService>()),
  readControllerResultRow: mocks.readControllerResultRow,
  readControllerResultCheckpoint: mocks.readControllerResultCheckpoint,
}));
vi.mock('../../executions/records.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  readExecutionEvaluationId: mocks.readExecutionEvaluationId,
}));

const org = '20000000-0000-4000-8000-000000000001';
const evaluation = '20000000-0000-4000-8000-000000000002';
const execution = '20000000-0000-4000-8000-000000000003';
const gradeId = '20000000-0000-4000-8000-000000000004';
const trial = 'scenario-0-agent-0-repeat-1';
const bucket = 'fixture-bucket';
const baseline = 'a'.repeat(64);
const organization = { id: org, status: 'active' as const };
const headers = { authorization: 'Bearer malm_fixture-key' };
const base = `/v1/orgs/${org}/executions/${execution}`;
const jsonHeaders = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
const parentRow = {
  scope: { org_id: org, evaluation_id: evaluation, execution_id: execution, request_id: gradeId },
  ref: { key: 'fixture', bytes: 1, sha256: baseline },
  prefix: 'orgs/1/executions/parent',
};
const trialRow = { ref: { sha256: 'c'.repeat(64) }, prefix: 'orgs/1/executions/trial' };
const reportFile = { path: 'report.html', bytes: 1, sha256: 'd'.repeat(64) };

const pool = openDatabase('postgresql://unused:unused@127.0.0.1:1/unused');
const store = createObjectStore({
  endpoint: 'http://127.0.0.1:9000',
  region: 'fixture',
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
});
const readJson = vi.spyOn(store, 'readJson');
const readVerified = vi.spyOn(store, 'readVerified');
let servers: Awaited<ReturnType<typeof buildServers>>;

const get = (url: string) => servers.publicApi.inject({ method: 'GET', url, headers });
const errorOf = (response: { json: () => unknown }) =>
  apiErrorResponseSchema.parse(response.json()).error;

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
    verifyBuiltInApiKey: (secret) =>
      secret === 'malm_fixture-key'
        ? Promise.resolve({ actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org })
        : Promise.reject(new ApiError(401, 'ORG_API_KEY_INVALID', 'Invalid test credential.')),
    storage: { store, bucket },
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
  mocks.readControllerExecutionResultRow.mockResolvedValue(null);
  mocks.readControllerResultRow.mockResolvedValue(trialRow);
});

test('the execution checkpoint prefers the parent result for the requested baseline', async () => {
  mocks.readControllerExecutionResultRow.mockResolvedValue(parentRow);
  mocks.readControllerExecutionCheckpoint.mockResolvedValue({ files: [] });

  const response = await get(`${base}/checkpoint?baseline=${baseline}`);

  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual({ files: [] });
  expect(response.headers).toMatchObject(jsonHeaders);
  // The tenant client is the first argument.
  expect(mocks.readControllerExecutionResultRow.mock.lastCall?.slice(1)).toStrictEqual([
    org,
    evaluation,
    execution,
    baseline,
  ]);
  expect(mocks.readControllerExecutionCheckpoint).toHaveBeenCalledWith(
    store,
    bucket,
    parentRow,
    expect.any(AbortSignal),
  );
  expect(mocks.readControllerResultRow).not.toHaveBeenCalled();
});

test('without a parent result the checkpoint falls back to the trial result', async () => {
  mocks.readControllerResultCheckpoint.mockResolvedValue({ files: [] });

  const response = await get(`${base}/checkpoint`);

  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual({ files: [] });
  expect(mocks.readControllerResultRow.mock.lastCall?.slice(1)).toStrictEqual([
    { org_id: org, evaluation_id: evaluation, execution_id: execution },
    undefined,
  ]);
  expect(mocks.readControllerResultCheckpoint).toHaveBeenCalledWith(
    { store, bucket },
    trialRow,
    expect.any(AbortSignal),
  );
});

test('a trial result that does not match the requested baseline is not found', async () => {
  const response = await get(`${base}/checkpoint?baseline=${baseline}`);

  expect(response.statusCode).toBe(404);
  expect(errorOf(response)).toMatchObject({
    code: 'NOT_FOUND',
    message: 'Saved evidence not found.',
  });
  expect(mocks.readControllerResultCheckpoint).not.toHaveBeenCalled();
});

test('a historical attempt reads only its own trial result', async () => {
  mocks.readControllerResultCheckpoint.mockResolvedValue({ files: [] });

  const checkpoint = await get(`${base}/trials/${trial}/attempts/2/checkpoint`);
  const artifact = await get(`${base}/trials/${trial}/attempts/2/artifacts/0`);

  expect(checkpoint.statusCode).toBe(200);
  expect(checkpoint.json()).toStrictEqual({ files: [] });
  expect(artifact.statusCode).toBe(404);
  expect(errorOf(artifact)).toMatchObject({
    code: 'NOT_FOUND',
    message: 'Execution artifact not found.',
  });
  expect(mocks.readControllerExecutionResultRow).not.toHaveBeenCalled();
  expect(mocks.readControllerResultRow.mock.lastCall?.slice(1)).toStrictEqual([
    { org_id: org, evaluation_id: evaluation, execution_id: execution },
    { trial_id: trial, attempt: 2 },
  ]);
});

test('a saved grade checkpoint returns its manifest', async () => {
  mocks.readControllerSavedResultRow.mockResolvedValue({ prefix: 'orgs/1/executions/1' });
  mocks.readControllerSavedCheckpoint.mockResolvedValue({ files: [] });

  const response = await get(`${base}/trials/${trial}/attempts/1/grades/${gradeId}/checkpoint`);

  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual({ files: [] });
  expect(response.headers).toMatchObject(jsonHeaders);
  expect(mocks.readControllerSavedResultRow.mock.lastCall?.slice(1)).toStrictEqual([
    org,
    evaluation,
    execution,
    trial,
    1,
    gradeId,
  ]);
});

test('the report reference needs a parent result for the baseline', async () => {
  const unpinned = await get(`${base}/report`);
  const missing = await get(`${base}/report?baseline=${baseline}`);
  mocks.readControllerExecutionResultRow.mockResolvedValue(parentRow);
  readJson.mockResolvedValue(reportFile);
  const found = await get(`${base}/report?baseline=${baseline}`);

  expect(unpinned.statusCode).toBe(404);
  expect(errorOf(unpinned)).toMatchObject({ code: 'NOT_FOUND', message: 'Report not found.' });
  expect(missing.statusCode).toBe(404);
  expect(found.statusCode).toBe(200);
  expect(found.json()).toStrictEqual({ file: reportFile });
  expect(found.headers).toMatchObject(jsonHeaders);
});

test('a report file name must match the stored report', async () => {
  const missing = await get(`${base}/report/files/report.html?baseline=${baseline}`);
  mocks.readControllerExecutionResultRow.mockResolvedValue(parentRow);
  readJson.mockResolvedValue(reportFile);
  const other = await get(`${base}/report/files/other.html?baseline=${baseline}`);

  expect(missing.statusCode).toBe(404);
  expect(errorOf(missing).message).toBe('Report not found.');
  expect(other.statusCode).toBe(404);
  expect(errorOf(other).message).toBe('Report file not found.');
});

test('result pages read the parent index at the requested cursor', async () => {
  const missing = await get(`${base}/result-pages?baseline=${baseline}`);
  mocks.readControllerExecutionResultRow.mockResolvedValue(parentRow);
  mocks.readControllerResultPage.mockResolvedValue({ items: [] });
  const found = await get(`${base}/result-pages?baseline=${baseline}&cursor=next`);

  expect(missing.statusCode).toBe(404);
  expect(errorOf(missing).message).toBe('Parent result index not found.');
  expect(found.statusCode).toBe(200);
  expect(found.json()).toStrictEqual({ checkpoint_sha256: baseline, page: { items: [] } });
  expect(found.headers).toMatchObject(jsonHeaders);
  expect(mocks.readControllerResultPage).toHaveBeenCalledWith(
    store,
    bucket,
    parentRow,
    'next',
    expect.any(AbortSignal),
  );
});

test('an execution artifact without inline report bytes streams from verified storage', async () => {
  mocks.readControllerResultCheckpoint.mockResolvedValue({ files: [reportFile] });
  readVerified.mockResolvedValue(Readable.from(Buffer.from('x')));

  const response = await get(`${base}/artifacts/0`);

  expect(response.statusCode).toBe(200);
  expect(response.rawPayload).toStrictEqual(Buffer.from('x'));
  expect(readVerified).toHaveBeenCalledWith(
    {
      bucket,
      key: `${trialRow.prefix}/objects/${reportFile.sha256}`,
      bytes: reportFile.bytes,
      sha256: reportFile.sha256,
    },
    expect.any(AbortSignal),
  );
});
