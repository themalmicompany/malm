import { apiErrorResponseSchema, type Organization } from '@malm/contracts';
import { inputManifestSchema, inputUploadPlanSchema } from '@malm/eval-contracts';
import { createObjectStore } from '@malm/object-storage';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { openDatabase } from '../../database/connection.ts';
import { buildServers } from '../../server.ts';
import { unusedBuiltIn } from '../../auth/built-in/unused.fixture.ts';

const mocks = vi.hoisted(() => ({
  checkRuntimeRole: vi.fn(),
  inOrganization: vi.fn(),
  execute: vi.fn(),
  readUploadPlan: vi.fn(),
  readCurrentInputs: vi.fn(),
}));

vi.mock('../../database/client.ts', () => ({
  checkRuntimeRole: mocks.checkRuntimeRole,
  inOrganization: mocks.inOrganization,
}));
vi.mock('./service.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  readUploadPlan: mocks.readUploadPlan,
  readCurrentInputs: mocks.readCurrentInputs,
}));

const org = '30000000-0000-4000-8000-000000000001';
const evaluation = '30000000-0000-4000-8000-000000000002';
const upload = '30000000-0000-4000-8000-000000000003';
const bucket = 'private-bucket';
const organization: Organization = { id: org, status: 'active' };
const sha = 'a'.repeat(64);
const store = createObjectStore({
  endpoint: 'http://127.0.0.1:9000',
  region: 'fixture',
  accessKeyId: 'fixture',
  secretAccessKey: 'fixture',
});
const current = { key: 'orgs/manifest.json', sha256: sha, bytes: 10, revision: 1 };
const plan = (state: 'open' | 'sealed', expiresAt = '2999-01-01T00:00:00.000Z') =>
  inputUploadPlanSchema.parse({
    id: upload,
    revision: 1,
    expires_at: expiresAt,
    state,
    files: [{ path: 'input.txt', bytes: 3, sha256: sha }],
    completed: [0],
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.inOrganization.mockImplementation(
    (
      _pool: unknown,
      _principal: unknown,
      work: (client: unknown, tenant: Organization) => Promise<unknown>,
    ) => work({ execute: mocks.execute }, organization),
  );
  mocks.readCurrentInputs.mockResolvedValue(current);
});

const publicApi = async () => {
  const pool = openDatabase('postgresql://unused:unused@127.0.0.1:1/unused');
  const app = await buildServers({
    ...unusedBuiltIn,
    pool,
    verifyBuiltInApiKey: () =>
      Promise.resolve({ actor: { kind: 'api-key' as const, id: 'key_inputs' }, org_id: org }),
    storage: { store, bucket },
  });
  onTestFinished(async () => {
    await Promise.all([app.publicApi.close(), app.privateApi.close()]);
    await app.telemetry.shutdown();
    await pool.$client.end();
  });
  return app.publicApi;
};
const headers = { authorization: 'Bearer malm_inputs-key' };
const uploadUrl = `/v1/orgs/${org}/uploads/${upload}`;
const errorCode = (body: string) => apiErrorResponseSchema.parse(JSON.parse(body)).error.code;

test('reading an upload returns its plan', async () => {
  mocks.readUploadPlan.mockResolvedValue({ evaluationId: evaluation, plan: plan('open') });
  const response = await (await publicApi()).inject({ method: 'GET', url: uploadUrl, headers });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual(plan('open'));
});

test('a file upload that is not an octet stream is refused before any reservation', async () => {
  mocks.readUploadPlan.mockResolvedValue({ evaluationId: evaluation, plan: plan('open') });
  const response = await (
    await publicApi()
  ).inject({ method: 'PUT', url: `${uploadUrl}/files/0`, headers, payload: { file: 'x' } });
  expect(response.statusCode).toBe(415);
  expect(errorCode(response.body)).toBe('UNSUPPORTED_MEDIA_TYPE');
});

test('completing a sealed upload returns the current inputs without sealing again', async () => {
  mocks.readUploadPlan.mockResolvedValue({ evaluationId: evaluation, plan: plan('sealed') });
  const seal = vi.spyOn(store, 'seal');
  const response = await (
    await publicApi()
  ).inject({ method: 'POST', url: `${uploadUrl}/complete`, headers });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual(current);
  expect(seal).not.toHaveBeenCalled();
});

test.each([
  ['a stale revision', plan('open'), 2],
  ['an expired plan', plan('open', '2000-01-01T00:00:00.000Z'), 1],
])('completing %s is refused before any transfer', async (_name, stale, revision) => {
  mocks.readUploadPlan.mockResolvedValue({ evaluationId: evaluation, plan: stale });
  mocks.execute.mockResolvedValue({ rows: [{ revision }] });
  const seal = vi.spyOn(store, 'seal');
  const response = await (
    await publicApi()
  ).inject({ method: 'POST', url: `${uploadUrl}/complete`, headers });
  expect(response.statusCode).toBe(409);
  expect(errorCode(response.body)).toBe('EVALUATION_INPUTS_INCOMPLETE');
  expect(mocks.execute).toHaveBeenCalledOnce();
  expect(seal).not.toHaveBeenCalled();
});

test.each([
  ['another organization', { org_id: evaluation }],
  ['another evaluation', { evaluation_id: org }],
  ['a missing file index', { files: [] }],
])('a stored manifest for %s is not served', async (_name, change) => {
  vi.spyOn(store, 'verify').mockResolvedValue({ bucket, ...current });
  vi.spyOn(store, 'readJson').mockResolvedValue(
    inputManifestSchema.parse({
      schema_version: 1,
      org_id: org,
      evaluation_id: evaluation,
      revision: 1,
      upload_id: upload,
      files: [{ path: 'input.txt', bytes: 3, sha256: sha, key: 'orgs/input' }],
      ...change,
    }),
  );
  const readVerified = vi.spyOn(store, 'readVerified');
  const response = await (
    await publicApi()
  ).inject({
    method: 'GET',
    url: `/v1/orgs/${org}/evaluations/${evaluation}/inputs/files/0`,
    headers,
  });
  expect(response.statusCode).toBe(404);
  expect(errorCode(response.body)).toBe('NOT_FOUND');
  expect(readVerified).not.toHaveBeenCalled();
});
