import type * as Account from '../../account.ts';
import { beforeEach, expect, test, vi } from 'vitest';

const boundary = vi.hoisted(() => ({ account: vi.fn(), evidence: vi.fn() }));
vi.mock('../../account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: boundary.account,
}));
vi.mock('../results/context.ts', () => ({
  loadEvidence: boundary.evidence,
  unchanged: vi.fn(),
}));

import { requestSavedEvaluation } from './request.ts';

const id = '20000000-0000-4000-8000-000000000001';
const account = { profile: 'fixture', allowLoopbackHttp: false };
const options = { evaluation: id, execution: id, trial: [] };

beforeEach(() => {
  vi.clearAllMocks();
  const loaded = {
    origin: 'https://fixture.invalid',
    profile: 'fixture',
    identity: { organization: { id } },
  };
  boundary.account.mockResolvedValue(loaded);
  // No verified saved evidence, as after a server restart or an interrupted cancel.
  boundary.evidence.mockResolvedValue({
    account: loaded,
    execution: {},
    manifest: null,
    hash: null,
  });
});

test('a rerun without saved evidence points the user to a new execution', async () => {
  await expect(requestSavedEvaluation('rerun', account, options)).rejects.toMatchObject({
    code: 'RERUN_BASELINE_UNAVAILABLE',
    message: 'Saved actions require a finalized execution and its verified saved native evidence.',
    hint: 'This execution cannot be rerun. Start a new execution with `malm eval execute`.',
  });
});

test('other saved actions keep the generic refusal hint', async () => {
  const error: unknown = await requestSavedEvaluation('grade', account, options).catch(
    (caught: unknown) => caught,
  );
  expect(error).toMatchObject({ code: 'GRADING_BASELINE_UNAVAILABLE' });
  expect(error instanceof Error && 'hint' in error ? error.hint : '').not.toContain(
    'malm eval execute',
  );
});
