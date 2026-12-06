import { z } from 'zod';
import { gradingRevisionSchema } from './grading-policy.schema.ts';

/** Current-execution association; individual immutable revisions remain in judgment directories. */
export const automaticJudgmentStateSchema = z
  .object({
    version: z.literal(1),
    execution_id: z.string().min(1),
    trial_id: z.string().min(1),
    task_execution_id: z.uuid(),
    policy_version: z.literal('independent-v1'),
    advisory: z.literal(false),
    checks: gradingRevisionSchema.optional(),
    status: z.enum([
      'capturing',
      'queued',
      'running',
      'completed',
      'error',
      'cancelled',
      'superseded',
    ]),
    task_finished_at: z.iso.datetime(),
    evidence_ready_at: z.iso.datetime().nullable(),
    queued_at: z.iso.datetime().nullable(),
    started_at: z.iso.datetime().nullable(),
    finished_at: z.iso.datetime().nullable(),
    snapshot: z
      .object({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/u) })
      .strict()
      .nullable(),
    reviews: z.array(
      z
        .object({
          expectation_id: z.string().min(1),
          status: z.enum(['queued', 'running', 'completed', 'error', 'timed_out', 'cancelled']),
          attempt_id: z.uuid().nullable(),
          path: z.string().nullable(),
        })
        .strict(),
    ),
    error: z.string().nullable(),
  })
  .strict();

export type AutomaticJudgmentState = z.infer<typeof automaticJudgmentStateSchema>;

export const independentJudgingSummarySchema = z
  .object({
    status: z.enum([
      'not_required',
      'pending',
      'capturing',
      'queued',
      'running',
      'completed',
      'error',
      'cancelled',
      'interrupted',
      'unavailable',
    ]),
    advisory: z.literal(false),
    completed: z.number().int().nonnegative(),
    required: z.number().int().nonnegative(),
    task_execution_id: z.uuid().nullable(),
    task_finished_at: z.iso.datetime().nullable(),
    evidence_ready_at: z.iso.datetime().nullable(),
    queued_at: z.iso.datetime().nullable(),
    started_at: z.iso.datetime().nullable(),
    finished_at: z.iso.datetime().nullable(),
    message: z.string().nullable(),
  })
  .strict();
export type IndependentJudgingSummary = z.infer<typeof independentJudgingSummarySchema>;
