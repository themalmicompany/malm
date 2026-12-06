import { z } from 'zod';

export const GradeOutcomeSchema = z.enum(['pass', 'fail', 'advisory', 'not-measured']);
export type GradeOutcome = z.infer<typeof GradeOutcomeSchema>;

export const GradeOutcomeCountsSchema = z
  .object({
    pass: z.int().nonnegative(),
    fail: z.int().nonnegative(),
    advisory: z.int().nonnegative(),
    'not-measured': z.int().nonnegative(),
  })
  .strict();
export type GradeOutcomeCounts = z.infer<typeof GradeOutcomeCountsSchema>;

export const GradeEnvelopeSchema = z
  .object({
    schema_version: z.literal('1.0.0'),
    grader: z.object({ name: z.literal('malm'), version: z.string().min(1) }).strict(),
    started_at: z.iso.datetime({ offset: true }),
    completed_at: z.iso.datetime({ offset: true }),
  })
  .strict();

export function countGradeOutcomes(outcomes: Iterable<GradeOutcome>): GradeOutcomeCounts {
  const counts: GradeOutcomeCounts = { pass: 0, fail: 0, advisory: 0, 'not-measured': 0 };
  for (const outcome of outcomes) {
    counts[outcome] += 1;
  }
  return counts;
}
