import { createHash } from 'node:crypto';
import type { OutgoingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { ApiError, apiErrorResponseSchema } from '@malm/contracts';
import { openDatabase } from '../database/connection.ts';
import type { Transaction } from '../database/connection.ts';
import type * as AnalysisAdmissionService from './analysis/admission.ts';
import type * as AnalysisArtifactsService from './analysis/artifacts.ts';
import type * as ControllerService from './results/controller.ts';
import type * as ControllerExecutionService from './results/controller-execution.ts';
import type * as ControllerSavedService from './results/controller-saved.ts';
import { createObjectStore } from '@malm/object-storage';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { buildServers } from '../server.ts';
import { unusedBuiltIn } from '../auth/built-in/unused.fixture.ts';
import { tenantClient } from '../database/tenant-client.fixture.ts';

const mocks = vi.hoisted(() => ({
  checkRuntimeRole: vi.fn(),
  inOrganization: vi.fn(),
  readControllerExecutionResultRow: vi.fn(),
  readControllerExecutionCheckpoint: vi.fn(),
  readControllerResultRow: vi.fn(),
  readControllerResultCheckpoint: vi.fn(),
  readControllerSavedResultRow: vi.fn(),
  readControllerSavedCheckpoint: vi.fn(),
  readAnalysis: vi.fn(),
  readAnalysisCheckpoint: vi.fn(),
  readExecutionEvaluationId: vi.fn(),
}));

vi.mock('../database/client.ts', () => ({
  checkRuntimeRole: mocks.checkRuntimeRole,
  inOrganization: mocks.inOrganization,
}));
vi.mock('./results/controller-execution.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ControllerExecutionService>()),
  readControllerExecutionResultRow: mocks.readControllerExecutionResultRow,
  readControllerExecutionCheckpoint: mocks.readControllerExecutionCheckpoint,
}));
vi.mock('./results/controller-saved.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ControllerSavedService>()),
  readControllerSavedResultRow: mocks.readControllerSavedResultRow,
  readControllerSavedCheckpoint: mocks.readControllerSavedCheckpoint,
}));
vi.mock('./results/controller.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ControllerService>()),
  readControllerResultRow: mocks.readControllerResultRow,
  readControllerResultCheckpoint: mocks.readControllerResultCheckpoint,
}));
vi.mock('./analysis/admission.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof AnalysisAdmissionService>()),
  readAnalysis: mocks.readAnalysis,
}));
vi.mock('./executions/records.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  readExecutionEvaluationId: mocks.readExecutionEvaluationId,
}));
vi.mock('./analysis/artifacts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof AnalysisArtifactsService>()),
  readAnalysisCheckpoint: mocks.readAnalysisCheckpoint,
}));

const org = '20000000-0000-4000-8000-000000000001';
const evaluation = '20000000-0000-4000-8000-000000000002';
const otherOrg = '20000000-0000-4000-8000-000000000009';
const execution = '20000000-0000-4000-8000-000000000003';
const gradeId = '20000000-0000-4000-8000-000000000004';
const analysisId = '20000000-0000-4000-8000-000000000005';
const trial = 'scenario-0-coding-agent-0-repeat-1';
const bucket = 'fixture-bucket';
const html = '<!doctype html><p>artifact body</p>';
const sha256 = createHash('sha256').update(html).digest('hex');
const bytes = Buffer.byteLength(html);
const file = { path: 'report.html', bytes, sha256 };
const organization = {
  id: org,
  status: 'active' as const,
};
const headers = { authorization: 'Bearer malm_fixture-key' };
const base = `/v1/orgs/${org}/executions/${execution}`;
const analysisBase = `/v1/orgs/${org}/analyses/${analysisId}`;
const attachmentHeaders = {
  'content-type': 'application/octet-stream',
  'content-length': String(bytes),
  'x-content-sha256': sha256,
  'content-disposition': 'attachment; filename="artifact-0"',
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
};

const pool = openDatabase('postgresql://unused:unused@127.0.0.1:1/unused');
const store = createObjectStore({
  endpoint: 'http://127.0.0.1:9000',
  region: 'fixture',
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
});
const readVerified = vi.spyOn(store, 'readVerified');
let servers: Awaited<ReturnType<typeof buildServers>>;

const responseHeaders = (response: { headers: OutgoingHttpHeaders }) => ({
  'content-type': response.headers['content-type'],
  'content-length': response.headers['content-length'],
  'x-content-sha256': response.headers['x-content-sha256'],
  'content-disposition': response.headers['content-disposition'],
  'cache-control': response.headers['cache-control'],
  'x-content-type-options': response.headers['x-content-type-options'],
  'content-security-policy': response.headers['content-security-policy'],
});

beforeAll(async () => {
  mocks.checkRuntimeRole.mockResolvedValue(undefined);
  mocks.inOrganization.mockImplementation(
    (
      _pool: unknown,
      _principal: unknown,
      work: (client: Transaction, org: typeof organization, keyId: string) => Promise<unknown>,
    ) => work(tenantClient(), organization, 'fixture-key'),
  );
  servers = await buildServers({
    ...unusedBuiltIn,
    pool,
    verifyBuiltInApiKey: (secret) => {
      if (secret !== 'malm_fixture-key') {
        return Promise.reject(new ApiError(401, 'ORG_API_KEY_INVALID', 'Invalid test credential.'));
      }
      return Promise.resolve({
        actor: { kind: 'api-key', id: 'fixture-key' },
        org_id: organization.id,
      });
    },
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
});

test('a saved grading artifact streams as an indexed binary attachment', async () => {
  mocks.readControllerSavedResultRow.mockResolvedValue({ prefix: 'orgs/1/executions/1' });
  mocks.readControllerSavedCheckpoint.mockResolvedValue({ files: [file] });
  readVerified.mockResolvedValue(Readable.from(Buffer.from(html)));
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${base}/trials/${trial}/attempts/1/grades/${gradeId}/artifacts/0`,
    headers,
  });
  expect(response.statusCode).toBe(200);
  expect(responseHeaders(response)).toStrictEqual(attachmentHeaders);
  expect(response.rawPayload).toStrictEqual(Buffer.from(html));
  expect(readVerified).toHaveBeenLastCalledWith(
    { bucket, key: `orgs/1/executions/1/objects/${sha256}`, bytes, sha256 },
    expect.any(AbortSignal),
  );
});

test('an execution artifact streams inline report bytes without storage I/O', async () => {
  mocks.readControllerExecutionResultRow.mockResolvedValue(null);
  mocks.readControllerResultRow.mockResolvedValue({
    ref: { sha256 },
    prefix: 'orgs/1/executions/2',
  });
  mocks.readControllerResultCheckpoint.mockResolvedValue({
    protocol: 'controller_execution_checkpoint_v1',
    files: [file],
    inline_report_html: html,
  });
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${base}/artifacts/0`,
    headers,
  });
  expect(response.statusCode).toBe(200);
  expect(responseHeaders(response)).toStrictEqual(attachmentHeaders);
  expect(response.rawPayload).toStrictEqual(Buffer.from(html));
  expect(readVerified).not.toHaveBeenCalled();
});

test('an analysis artifact streams as an indexed binary attachment', async () => {
  mocks.readAnalysis.mockResolvedValue({ id: analysisId });
  mocks.readAnalysisCheckpoint.mockResolvedValue({
    manifest: { files: [file] },
    prefix: 'orgs/1/executions/3',
  });
  readVerified.mockResolvedValue(Readable.from(Buffer.from(html)));
  const response = await servers.publicApi.inject({
    method: 'GET',
    url: `${analysisBase}/artifacts/0`,
    headers,
  });
  expect(response.statusCode).toBe(200);
  expect(responseHeaders(response)).toStrictEqual(attachmentHeaders);
  expect(response.rawPayload).toStrictEqual(Buffer.from(html));
  expect(readVerified).toHaveBeenLastCalledWith(
    { bucket, key: `orgs/1/executions/3/objects/${sha256}`, ...file },
    expect.any(AbortSignal),
  );
});

test('another organization cannot read result or analysis attachments', async () => {
  const denied = async (url: string) => {
    const response = await servers.publicApi.inject({ method: 'GET', url, headers });
    expect(response.statusCode).toBe(404);
    const { request_id: responseRequestId, ...error } = apiErrorResponseSchema.parse(
      response.json(),
    ).error;
    expect(responseRequestId).toStrictEqual(expect.any(String));
    expect(error).toStrictEqual({
      code: 'NOT_FOUND',
      message: 'Resource not found.',
      retryable: false,
      hint: 'Check the resource ID within the selected organization.',
    });
  };
  await denied(`${base.replace(org, otherOrg)}/artifacts/0`);
  await denied(`${analysisBase.replace(org, otherOrg)}/artifacts/0`);
  expect(mocks.readControllerResultRow).not.toHaveBeenCalled();
  expect(mocks.readAnalysis).not.toHaveBeenCalled();
  expect(readVerified).not.toHaveBeenCalled();
});

test('missing and malformed artifacts never stream bytes', async () => {
  mocks.readControllerSavedResultRow.mockResolvedValue({ prefix: 'orgs/1/executions/1' });
  mocks.readControllerSavedCheckpoint.mockResolvedValue({ files: [] });
  mocks.readAnalysis.mockResolvedValue({ id: analysisId });
  mocks.readAnalysisCheckpoint.mockResolvedValue({
    manifest: { files: [] },
    prefix: 'orgs/1/executions/3',
  });
  const missing = async (url: string, message: string) => {
    const response = await servers.publicApi.inject({ method: 'GET', url, headers });
    expect(response.statusCode).toBe(404);
    const { request_id: responseRequestId, ...error } = apiErrorResponseSchema.parse(
      response.json(),
    ).error;
    expect(responseRequestId).toStrictEqual(expect.any(String));
    expect(error).toStrictEqual({
      code: 'NOT_FOUND',
      message,
      retryable: false,
      hint: 'Check the resource ID within the selected organization.',
    });
  };
  await missing(
    `${base}/trials/${trial}/attempts/1/grades/${gradeId}/artifacts/0`,
    'Saved grade artifact not found.',
  );
  await missing(`${analysisBase}/artifacts/0`, 'Analysis artifact not found.');
  const malformed = await servers.publicApi.inject({
    method: 'GET',
    url: `${base}/trials/${trial}/attempts/1/grades/${gradeId}/artifacts/zero`,
    headers,
  });
  expect(malformed.statusCode).toBe(400);
  expect(apiErrorResponseSchema.parse(malformed.json()).error.code).toBe('INVALID_REQUEST');
  expect(readVerified).not.toHaveBeenCalled();
});
