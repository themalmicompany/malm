import { z } from 'zod';
import {
  controllerFailureCauseSchema,
  controllerTrialFailureSchema,
} from './controller/failure.schema.ts';

export const executionStatusSchema = z.enum([
  'queued',
  'preparing',
  'running',
  'finalizing',
  'completed',
  'failed',
  'stopping',
  'cancelled',
  'unknown',
]);
const executionWaitCodes = ['observation_missing', 'awaiting_capture', 'awaiting_release'] as const;
export const executionWaitSchema = z
  .object({
    code: z.enum(executionWaitCodes),
    message: z.string().min(1).max(240),
    trials: z.number().int().positive(),
  })
  .strict();
const kubernetesExecutionWaitSchema = executionWaitSchema.extend({
  code: z.enum([
    ...executionWaitCodes,
    'awaiting_receipt',
    'awaiting_reviewer_cleanup',
    'machine_capacity',
  ] as const),
});
/** Why the controller holds queued trials: the binding resource and one trial's reservation. */
export const executionCapacityWaitSchema = z
  .object({
    limit: z.enum(['memory', 'disk']),
    per_trial_mib: z.number().int().positive(),
  })
  .strict();
const executionCount = z.number().int().nonnegative();
const countTotal = (counts: Record<string, number>) =>
  Object.values(counts).reduce((sum, value) => sum + value, 0);
/** Every per-trial tally covers the selection; reviews never exceed it. */
const statusCountsMatch = (status: z.infer<typeof kubernetesStatusCountsSchema>) => {
  const { total: reviews, ...reviewCounts } = status.automatic_reviews;
  const exact = [status.trials, status.capture, status.stop, status.release, status.verdicts];
  return (
    exact.every((counts) => countTotal(counts) === status.total) &&
    countTotal(status.review_release) <= status.total &&
    countTotal(reviewCounts) === reviews &&
    reviews <= status.total
  );
};
export const kubernetesExecutionStageSchema = z.enum([
  'queued',
  'preparing',
  'requested',
  'running',
  'stopping',
  'finalizing',
  'completed',
  'failed',
  'cancelled',
  'unknown',
]);
const kubernetesStatusCountsSchema = z
  .object({
    observed_at: z.iso.datetime().nullable(),
    stage: kubernetesExecutionStageSchema,
    total: executionCount,
    wait: kubernetesExecutionWaitSchema.nullable(),
    /** The recorded launch cause of each failed or incomplete trial, in selection order. */
    trial_failures: z.array(controllerTrialFailureSchema).max(256).default([]),
    /** Why preparation failed before any trial could start; null when it did not. */
    preparation_failure: controllerFailureCauseSchema.nullable().default(null),
    /** Why the controller ended the whole execution as failed; null when it did not. */
    execution_failure: controllerFailureCauseSchema.nullable().default(null),
    trials: z
      .object({
        queued: executionCount,
        preparing: executionCount,
        requested: executionCount,
        running: executionCount,
        stopping: executionCount,
        finalizing: executionCount,
        completed: executionCount,
        failed: executionCount,
        cancelled: executionCount,
        unknown: executionCount,
      })
      .strict(),
    automatic_reviews: z
      .object({
        total: executionCount,
        queued: executionCount,
        requested: executionCount,
        verified: executionCount,
        failed: executionCount,
        cancelled: executionCount,
        unknown: executionCount,
      })
      .strict(),
    verdicts: z
      .object({
        passed: executionCount,
        failed: executionCount,
        incomplete: executionCount,
      })
      .strict(),
    capture: z
      .object({
        complete: executionCount,
        pending: executionCount,
        unavailable: executionCount,
      })
      .strict(),
    stop: z
      .object({
        verified: executionCount,
        not_started: executionCount,
        unverified: executionCount,
      })
      .strict(),
    release: z
      .object({
        verified: executionCount,
        pending_receipt: executionCount,
        not_started: executionCount,
        unreleased: executionCount,
        unverified: executionCount,
      })
      .strict(),
    review_release: z
      .object({
        verified: executionCount,
        pending: executionCount,
        not_started: executionCount,
      })
      .strict()
      .default({ verified: 0, pending: 0, not_started: 0 }),
    report: z
      .object({
        ready: z.boolean(),
        status: z.enum(['completed', 'failed', 'cancelled', 'unknown']).nullable(),
      })
      .strict(),
    timings: z
      .object({
        requested_at: z.iso.datetime().nullable(),
        started_at: z.iso.datetime().nullable(),
        stopped_at: z.iso.datetime().nullable(),
        captured_at: z.iso.datetime().nullable(),
        released_at: z.iso.datetime().nullable(),
        review_requested_at: z.iso.datetime().nullable().default(null),
        review_started_at: z.iso.datetime().nullable().default(null),
        review_committed_at: z.iso.datetime().nullable().default(null),
      })
      .strict(),
  })
  .strict();
export const kubernetesExecutionStatusSchema = kubernetesStatusCountsSchema.superRefine(
  (status, context) => {
    if (!statusCountsMatch(status)) {
      context.addIssue({
        code: 'custom',
        message: 'Execution status counts must account for the selected attempts.',
      });
    }
  },
);
export const executionTrialProgressSchema = z
  .object({
    total: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    preparing: z.number().int().nonnegative(),
    running: z.number().int().nonnegative(),
    finalizing: z.number().int().nonnegative(),
    stopping: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
    retained: z.number().int().nonnegative(),
    requested_concurrency: z.number().int().positive().optional(),
    effective_concurrency: z.number().int().positive().optional(),
    admitted_pending: z.number().int().nonnegative().optional(),
    materialized: z.number().int().nonnegative().optional(),
    wait: executionWaitSchema.optional(),
    admission_blocker: z
      .object({ code: z.string(), message: z.string() })
      .strict()
      .nullable()
      .optional(),
  })
  .strict()
  .refine(
    (counts) =>
      counts.retained <= counts.total &&
      (counts.materialized === undefined || counts.materialized <= counts.total) &&
      (counts.admitted_pending === undefined || counts.admitted_pending <= counts.retained) &&
      (counts.wait === undefined || counts.wait.trials <= counts.retained) &&
      executionStatusSchema.options.reduce((sum, status) => sum + counts[status], 0) ===
        counts.total,
    'Trial counts must account for the complete selection.',
  );
