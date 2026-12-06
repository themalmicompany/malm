import { expect, test } from 'vitest';
import { inputUploadPlanSchema } from '@malm/eval-contracts';
import { markInputFileComplete, requireCompleteInputPlan } from './service.ts';

const plan = inputUploadPlanSchema.parse({
  id: '20000000-0000-4000-8000-000000000001',
  revision: 1,
  expires_at: '2026-12-03T00:00:00.000Z',
  state: 'open',
  files: [{ path: 'input.json', bytes: 1, sha256: 'a'.repeat(64) }],
  completed: [],
});

test('an interrupted input upload cannot be completed', () => {
  expect(() => requireCompleteInputPlan(plan)).toThrow(
    expect.objectContaining({ code: 'EVALUATION_INPUTS_INCOMPLETE' }),
  );
});

test('retrying a completed input file records it only once', () => {
  const uploaded = markInputFileComplete(plan, 0);
  expect(markInputFileComplete(uploaded, 0).completed).toStrictEqual([0]);
  expect(requireCompleteInputPlan(uploaded)).toStrictEqual(uploaded);
});
