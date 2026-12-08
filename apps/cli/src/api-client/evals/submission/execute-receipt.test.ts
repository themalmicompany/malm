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
  vi.clearAllMocks();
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
  expect(result.success).toBe(false);
});

test('--receipt alone is accepted', () => {
  expect(
    executeOptionsSchema.safeParse({ evaluation: evaluationId, receipt: 'x.json' }).success,
  ).toBe(true);
});

test.each([
  { name: 'another evaluation', receipt: receiptFor({ evaluation_id: orgId }) },
  { name: 'another organization', receipt: receiptFor({ organization_id: evaluationId }) },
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

test('--resume replays the saved request id instead of minting a new one', async () => {
  api.write.mockResolvedValue({ id: 'ignored' });
  await expect(resume(receiptFor())).rejects.toMatchObject({ code: 'SUBMISSION_UNCERTAIN' });
  expect(api.write).toHaveBeenCalledTimes(1);
  expect(api.write.mock.calls[0]?.[2]).toBe(`/v1/orgs/${orgId}/executions`);
  expect(api.write.mock.calls[0]?.[4]).toMatchObject({ method: 'POST', json: request });
  expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toStrictEqual(receiptFor());
});

test('--resume reads an already accepted execution instead of submitting again', async () => {
  api.read.mockResolvedValue({ id: 'ignored' });
  await expect(
    resume(receiptFor({ execution_id: '20000000-0000-4000-8000-000000000004' })),
  ).rejects.toMatchObject({ code: 'SUBMISSION_UNCERTAIN' });
  expect(api.read.mock.calls[0]?.[2]).toBe(
    `/v1/orgs/${orgId}/executions/20000000-0000-4000-8000-000000000004`,
  );
  expect(api.write).not.toHaveBeenCalled();
});
