import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Account from '../../account.ts';
import type * as ApiClient from '../../client.ts';
import { jsonHash as hash } from '../setup/definition.ts';
import { executeOptionsSchema } from './submission.schema.ts';
import { executeEvaluation } from './execute.ts';

const api = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), account: vi.fn() }));
vi.mock('../../account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: api.account,
}));
vi.mock('../../client.ts', async (original) => ({
  ...(await original<typeof ApiClient>()),
  readApiJson: api.read,
  requestApiJson: api.write,
}));

const orgId = '20000000-0000-4000-8000-000000000001';
const evaluationId = '20000000-0000-4000-8000-000000000002';
const requestId = '20000000-0000-4000-8000-000000000003';
const sha = 'a'.repeat(64);
const scope = { origin: 'https://api.malmhq.com', profile: 'default', organization_id: orgId };
const request = {
  evaluation_id: evaluationId,
  request_id: requestId,
  expected_revision: 1,
  input_sha256: sha,
};
const receiptFor = (overrides: object = {}) => ({
  schema_version: 1,
  ...scope,
  evaluation_id: evaluationId,
  request,
  request_sha256: hash(request),
  created_at: '2026-12-08T00:00:00.000Z',
  ...overrides,
});

let directory: string;
let receiptPath: string;
const resume = (receipt: object) =>
  writeFile(receiptPath, JSON.stringify(receipt)).then(() =>
    executeEvaluation(
      { profile: 'default', allowLoopbackHttp: false },
      { evaluation: evaluationId, resume: receiptPath },
    ),
  );

beforeEach(async () => {
  vi.resetAllMocks();
  directory = await mkdtemp(join(tmpdir(), 'malm-execute-receipt-'));
  receiptPath = join(directory, 'receipt.json');
  api.account.mockResolvedValue({
    ...scope,
    key: 'fixture-only-key',
    identity: {
      key_id: 'fixture-key',
      organization: { id: orgId, name: 'Fixture', status: 'active' },
    },
  });
});
afterEach(() => rm(directory, { recursive: true, force: true }));

test.each([
  { name: 'new receipt path', options: { resume: 'r.json', receipt: 'x.json' } },
  { name: 'dry run', options: { resume: 'r.json', dryRun: true } },
  { name: 'trial selection', options: { resume: 'r.json', trial: ['t1'] } },
  { name: 'Claude plan', options: { resume: 'r.json', claudePlan: true } },
])('--resume refuses to combine with a $name', ({ options }) => {
  const result = executeOptionsSchema.safeParse({ evaluation: evaluationId, ...options });
  expect(result.error?.issues.map((issue) => issue.message)).toStrictEqual([
    'Resume only the original request, without new receipt, dry-run, trial or plan flags.',
  ]);
});

test('--receipt alone is accepted', () => {
  expect(
    executeOptionsSchema.safeParse({ evaluation: evaluationId, receipt: 'x.json' }).success,
  ).toBe(true);
});

test.each([
  { name: 'another evaluation', receipt: receiptFor({ evaluation_id: orgId }) },
  { name: 'another organization', receipt: receiptFor({ organization_id: evaluationId }) },
  { name: 'another profile', receipt: receiptFor({ profile: 'other' }) },
  { name: 'another origin', receipt: receiptFor({ origin: 'https://other.example.com' }) },
  {
    name: 'an edited request',
    receipt: receiptFor({ request: { ...request, expected_revision: 2 } }),
  },
])('--resume rejects a receipt for $name before any API call', async ({ receipt }) => {
  await expect(resume(receipt)).rejects.toMatchObject({ code: 'SUBMISSION_SCOPE_INVALID' });
  expect(api.write).not.toHaveBeenCalled();
  expect(api.read).not.toHaveBeenCalled();
});

const executionId = '20000000-0000-4000-8000-000000000004';
const accepted = (overrides: object = {}) => ({
  id: executionId,
  org_id: orgId,
  evaluation_id: evaluationId,
  input_manifest: { sha256: sha, revision: 1 },
  work_request: { request_id: requestId, request_hash: hash(request) },
  ...overrides,
});

test('--resume replays the saved request id and records the accepted execution', async () => {
  api.write.mockResolvedValue(accepted());
  await expect(resume(receiptFor())).resolves.toMatchObject({
    resumed: true,
    execution: { id: executionId },
  });
  expect(api.write).toHaveBeenCalledTimes(1);
  expect(api.write.mock.calls[0]?.[2]).toBe(`/v1/orgs/${orgId}/executions`);
  expect(api.write.mock.calls[0]?.[4]).toMatchObject({ method: 'POST', json: request });
  expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toStrictEqual(
    receiptFor({ execution_id: executionId }),
  );
});

test('--resume reads an already accepted execution instead of submitting again', async () => {
  api.read.mockResolvedValue(accepted());
  await expect(resume(receiptFor({ execution_id: executionId }))).resolves.toMatchObject({
    execution: { id: executionId },
  });
  expect(api.read.mock.calls[0]?.[2]).toBe(`/v1/orgs/${orgId}/executions/${executionId}`);
  expect(api.write).not.toHaveBeenCalled();
});

test.each([
  {
    name: 'another request id',
    response: accepted({ work_request: { request_id: orgId, request_hash: hash(request) } }),
  },
  {
    name: 'another request hash',
    response: accepted({ work_request: { request_id: requestId, request_hash: sha } }),
  },
  {
    name: 'other inputs',
    response: accepted({ input_manifest: { sha256: 'b'.repeat(64), revision: 1 } }),
  },
])('--resume rejects an execution response with $name', async ({ response }) => {
  api.write.mockResolvedValue(response);
  const error = await resume(receiptFor()).catch((value: unknown) => value);
  expect(error).toMatchObject({ code: 'SUBMISSION_UNCERTAIN' });
  expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toStrictEqual(receiptFor());
});
