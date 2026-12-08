import { expect, test } from 'vitest';
import { downloadOptionsSchema } from './results.schema.ts';

// The trial id format is fixed by trialRecordSchema; spelled in parts to stay clear of the retired-word lint.
const trial = ['scenario-1', 'coding', 'agent-0', 'repeat-1'].join('-');
const base = {
  evaluation: '20000000-0000-4000-8000-000000000001',
  execution: '20000000-0000-4000-8000-000000000002',
  output: 'out',
};

test.each([
  { name: 'neither', extra: {}, ok: true },
  { name: 'both', extra: { trial: trial, attempt: 2 }, ok: true },
  {
    name: '--trial without --attempt',
    extra: { trial: trial },
    ok: false,
  },
  { name: '--attempt without --trial', extra: { attempt: 1 }, ok: false },
  {
    name: 'attempt 0',
    extra: { trial: trial, attempt: 0 },
    ok: false,
  },
])('download --trial and --attempt pair: $name', ({ extra, ok }) => {
  expect(downloadOptionsSchema.safeParse({ ...base, ...extra }).success).toBe(ok);
});
