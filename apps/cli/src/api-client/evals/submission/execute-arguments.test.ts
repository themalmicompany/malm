import { expect, test, vi } from 'vitest';
import type * as Account from '../../account.ts';
import { loadAccount } from '../../account.ts';
import { executeEvaluation } from './execute.ts';

vi.mock('../../account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: vi
    .fn()
    .mockRejectedValue(new Error('Invalid arguments must stop before account loading.')),
}));

const account = { profile: 'fixture', allowLoopbackHttp: false };
const evaluationId = '00000000-0000-4000-8000-000000000001';

test('a schema-invalid evaluation ID exits 2 with the invalid-arguments code', async () => {
  const error = await executeEvaluation(account, { evaluation: 'not-a-uuid' }).catch(
    (value: unknown) => value,
  );
  expect.assert(error instanceof Error);
  expect(error).toMatchObject({
    code: 'INVALID_ARGUMENTS',
    exitCode: 2,
    hint: 'Run malm --help or the relevant command --help for valid usage.',
  });
  expect(error.message).toBe('evaluation: Invalid UUID');
  expect(loadAccount).not.toHaveBeenCalled();
});

test.each([
  {
    options: { resume: 'fixture-receipt.json', dryRun: true },
    message:
      'Execute options: Resume only the original request, without new receipt, dry-run, trial or plan flags.',
  },
  { options: { trial: [''] }, message: 'trial.0: Too small' },
] satisfies {
  options: Omit<Parameters<typeof executeEvaluation>[1], 'evaluation'>;
  message: string;
}[])(
  'schema-invalid execute options exit 2 with context for $options',
  async ({ options, message }) => {
    const error = await executeEvaluation(account, { ...options, evaluation: evaluationId }).catch(
      (value: unknown) => value,
    );
    expect.assert(error instanceof Error);
    expect(error).toMatchObject({ code: 'INVALID_ARGUMENTS', exitCode: 2 });
    expect(error.message).toContain(message);
    expect(loadAccount).not.toHaveBeenCalled();
  },
);
