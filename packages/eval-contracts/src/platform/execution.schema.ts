import { taskEnforcementSchema } from './task-admission/resources/profile.schema.ts';
import { z } from 'zod';
import {
  actorSchema,
  resourceIdSchema,
  traceparentSchema,
  canonicalJson,
  toJsonValue,
} from '@malm/contracts';
import { trialSelectionManifestSchema } from './selection/manifest.schema.ts';
import { trialSelectionBatch } from './selection/manifest.ts';
import { trialMatrixSize } from '../execution/enumerate-trials.ts';
import { hostedEvalConfigSchema } from './evaluation.schema.ts';
import {
  inputReferenceSchema,
  sha256Schema,
  checkpointReferenceSchema,
  inputPathSchema,
} from './inputs.schema.ts';

import { gradeSchema } from '../results/grade.schema.ts';
import { trialRecordSchema } from '../execution/trial-record.schema.ts';
import {
  controllerFailureCauseSchema,
  controllerTrialFailureSchema,
} from './controller/failure.schema.ts';

export const executionSelectionSchema = z
  .object({
    trials: z.array(z.string().min(1).max(120)).min(1).optional(),
  })
  .strict();
/**
 * An explicit authentication choice only. The credential itself is never part
 * of a submission; a local CLI-owned Secret carries it and the controller
 * derives that Secret's name from the execution id.
 */
export const executionPlanSchema = z.enum(['claude-plan', 'chatgpt-plan']);
export type ExecutionPlan = z.infer<typeof executionPlanSchema>;
/** The plan an agent runs on when it is added: Claude Code on a Claude plan, Codex on a ChatGPT plan. */
export const agentPlan = (agent: { kind: string }): ExecutionPlan | undefined =>
  agent.kind === 'claude' ? 'claude-plan' : agent.kind === 'codex' ? 'chatgpt-plan' : undefined;
/** The plans this execution runs on: Claude Code agents on a Claude plan, Codex agents on a ChatGPT plan. */
export const executionAuthSchema = z
  .object({
    plans: z
      .array(executionPlanSchema)
      .min(1)
      .refine((plans) => new Set(plans).size === plans.length, 'Each plan may appear once.'),
  })
  .strict();
export const executionSubmissionSchema = executionSelectionSchema
  .extend({
    evaluation_id: resourceIdSchema,
    request_id: resourceIdSchema,
    expected_revision: z.number().int().positive(),
    input_sha256: sha256Schema,
    auth: executionAuthSchema.optional(),
  })
  .strict();
export const trialSelectionSchema = z
  .object({
    trial_id: z.string(),
    scenario_id: z.string(),
    coding_agent_index: z.number().int().nonnegative(),
    repetition: z.number().int().positive(),
    attempt: z.number().int().positive(),
  })
  .strict();
export const executionGradeRequestSchema = z
  .object({
    request_id: resourceIdSchema,
    expected_revision: z.number().int().positive().max(2147483646),
    baseline_sha256: sha256Schema,
    trials: z
      .array(trialRecordSchema.pick({ trial_id: true, attempt: true }).strict())
      .min(1)

      .refine(
        (trials) => new Set(trials.map((trial) => trial.trial_id)).size === trials.length,
        'Select each saved trial only once.',
      ),
  })
  .strict();
export const executionRenderRequestSchema = executionGradeRequestSchema.extend({
  trials: z
    .array(executionGradeRequestSchema.shape.trials.element)

    .refine(
      (trials) => new Set(trials.map((trial) => trial.trial_id)).size === trials.length,
      'Select each saved trial only once.',
    ),
});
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
const countTotal = (counts: readonly number[]) => counts.reduce((sum, value) => sum + value, 0);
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
export const kubernetesExecutionStatusSchema = z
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
  .strict()
  .superRefine((status, context) => {
    if (
      countTotal(Object.values(status.trials)) !== status.total ||
      countTotal(Object.values(status.capture)) !== status.total ||
      countTotal(Object.values(status.stop)) !== status.total ||
      countTotal(Object.values(status.release)) !== status.total ||
      countTotal(Object.values(status.review_release)) > status.total ||
      countTotal(Object.values(status.verdicts)) !== status.total ||
      countTotal([
        status.automatic_reviews.queued,
        status.automatic_reviews.requested,
        status.automatic_reviews.verified,
        status.automatic_reviews.failed,
        status.automatic_reviews.cancelled,
        status.automatic_reviews.unknown,
      ]) !== status.automatic_reviews.total ||
      status.automatic_reviews.total > status.total
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Execution status counts must account for the selected attempts.',
      });
    }
  });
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
const workRequestBaseSchema = z
  .object({
    request_id: resourceIdSchema,
    request_hash: sha256Schema,
    action_revision: z.number().int().positive(),
    state: z.enum(['queued', 'assigned', 'started', 'finished', 'failed', 'cancelled']),
    requested_by: actorSchema,
    requested_at: z.iso.datetime(),
    traceparent: traceparentSchema.optional(),
  })
  .strict();
export const executeWorkRequestSchema = workRequestBaseSchema
  .extend({ action: z.literal('execute') })
  .strict();
export const gradeWorkRequestSchema = workRequestBaseSchema
  .extend({
    action: z.literal('grade'),
    baseline: z
      .object({ manifest_sha256: sha256Schema, checkpoint: checkpointReferenceSchema })
      .strict(),
    grading_revisions: z
      .array(
        trialRecordSchema
          .pick({ trial_id: true, attempt: true })
          .extend({
            grade_id: gradeSchema.shape.grade_id,
            created_at: gradeSchema.shape.created_at,
          })
          .strict(),
      )
      .min(1)

      .refine(
        (trials) =>
          new Set(trials.map((trial) => trial.trial_id)).size === trials.length &&
          new Set(trials.map((trial) => trial.grade_id)).size === trials.length,
        'Grading requires unique trials and grade revisions.',
      ),
  })
  .strict();
export const renderWorkRequestSchema = gradeWorkRequestSchema
  .extend({
    action: z.literal('render'),
    grading_revisions: z.array(gradeWorkRequestSchema.shape.grading_revisions.element).max(0),
  })
  .strict();
export const judgeWorkRequestSchema = gradeWorkRequestSchema
  .extend({
    action: z.literal('judge'),
    grading_revisions: z
      .array(
        gradeWorkRequestSchema.shape.grading_revisions.element
          .extend({
            source_state: z.object({ path: inputPathSchema, sha256: sha256Schema }).strict(),
          })
          .strict(),
      )
      .min(1)

      .refine(
        (trials) =>
          new Set(trials.map((trial) => trial.trial_id)).size === trials.length &&
          new Set(trials.map((trial) => trial.grade_id)).size === trials.length,
        'Judging requires unique trials and grade revisions.',
      ),
  })
  .strict();
export const rerunWorkRequestSchema = workRequestBaseSchema
  .extend({
    action: z.literal('rerun'),
    baseline: gradeWorkRequestSchema.shape.baseline,
    rerun_trials: z
      .array(trialSelectionSchema.extend({ attempt: z.number().int().min(2).max(2147483647) }))
      .min(1)

      .refine(
        (trials) => new Set(trials.map((trial) => trial.trial_id)).size === trials.length,
        'Select each rerun trial only once.',
      ),
  })
  .strict();

export const workRequestSchema = z.discriminatedUnion('action', [
  executeWorkRequestSchema,
  gradeWorkRequestSchema,
  renderWorkRequestSchema,
  judgeWorkRequestSchema,
  rerunWorkRequestSchema,
]);
export const executionResourcesSchema = z
  .object({
    concurrency: z.number().int().positive(),
    cpu_millis: z.number().int().positive(),
    memory_mib: z.number().int().positive(),
    disk_mib: z.number().int().positive(),
    pids: z.number().int().positive(),
    timeout_seconds: z.number().int().nonnegative(),
  })
  .strict();
export const preparationStageSchema = z.enum(['starting', 'building-image', 'completed']);
export const preparationProgressEventSchema = z
  .object({ stage: preparationStageSchema, started_at: z.iso.datetime() })
  .strict();
export const executionProgressSchema = preparationProgressEventSchema
  .extend({
    request_id: resourceIdSchema,
    owner_epoch: z.number().int().positive(),
    observed_at: z.iso.datetime(),
  })
  .strict();
export const executionObservationSchema = z
  .object({
    observed_at: z.iso.datetime(),
    progress: executionProgressSchema.nullable(),
    uncertainty_reason: z
      .enum(['worker_contact_expired', 'evidence_capture_pending', 'cause_unknown'])
      .nullable(),
    capture: z.enum(['complete', 'pending', 'unavailable']),
    capture_issue: z
      .enum(['TRIAL_CHECKPOINT_INCOMPLETE', 'TRIAL_CHECKPOINT_SCOPE_INVALID'])
      .nullable(),
    release: z.enum(['acknowledged', 'unverified']),
    failure: z
      .object({
        stage: z.string(),
        code: z.string(),
        message: z.string(),
        trials_started: z.enum(['no', 'yes', 'unknown']),
        next: z.string(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export const executionSchema = z
  .object({
    id: resourceIdSchema,
    progress: executionTrialProgressSchema.optional(),
    kubernetes_status: kubernetesExecutionStatusSchema.optional(),
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    config_snapshot: hostedEvalConfigSchema,
    input_manifest: inputReferenceSchema,
    selected_trials: z.array(trialSelectionSchema),
    selection_manifest: trialSelectionManifestSchema.optional(),
    status: executionStatusSchema,
    work_request: workRequestSchema,
    resources: executionResourcesSchema,
    worker_id: resourceIdSchema.nullable(),
    owner_epoch: z.number().int().nonnegative(),
    cancel_requested_at: z.iso.datetime().nullable(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
    observation: executionObservationSchema.optional(),
  })
  .strict()
  .superRefine((execution, context) => {
    const manifest = execution.selection_manifest;
    const progress = execution.progress;
    if (
      progress &&
      (progress.total !== (manifest?.count ?? execution.selected_trials.length) ||
        (progress.requested_concurrency !== undefined &&
          progress.requested_concurrency !== execution.config_snapshot.settings.concurrency) ||
        (progress.effective_concurrency !== undefined &&
          progress.effective_concurrency >
            Math.min(
              execution.config_snapshot.settings.concurrency,
              execution.resources.concurrency,
            )))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['progress'],
        message: 'Progress differs from the accepted selection or concurrency allowance.',
      });
    }
    if (!manifest) {
      if (!execution.selected_trials.length) {
        context.addIssue({
          code: 'custom',
          path: ['selected_trials'],
          message: 'Execution requires a frozen selection.',
        });
      }
      return;
    }
    if (
      manifest.config_sha256 !== canonicalJson(toJsonValue(execution.config_snapshot)).hash ||
      manifest.matrix_size !== trialMatrixSize(execution.config_snapshot)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['selection_manifest'],
        message: 'Selection differs from the frozen configuration.',
      });
      return;
    }
    const expected =
      manifest.count > 64
        ? []
        : trialSelectionBatch(execution.id, execution.config_snapshot, manifest, 0, 64).map(
            ({ trial_id, scenario_id, coding_agent_index, repetition, attempt }) => ({
              trial_id,
              scenario_id,
              coding_agent_index,
              repetition,
              attempt,
            }),
          );
    if (
      canonicalJson(toJsonValue(expected)).hash !==
      canonicalJson(toJsonValue(execution.selected_trials)).hash
    ) {
      context.addIssue({
        code: 'custom',
        path: ['selection_manifest'],
        message: 'Execution selection differs from its frozen configuration.',
      });
    }
  });
export const executionPreviewSchema = z
  .object({
    revision: z.number().int().positive(),
    trials: z.array(trialSelectionSchema).min(1),
    inputs_ready: z.boolean(),
    requested_concurrency: z.number().int().positive(),
    trial_count: z.number().int().positive().optional(),
    selection_manifest: trialSelectionManifestSchema.optional(),
    effective_concurrency: z.number().int().positive().optional(),
    trial_allowance: z.number().int().positive().optional(),
    resources: executionResourcesSchema,
    task_enforcement: taskEnforcementSchema.nullable(),
    preparation_timeout_seconds: z.number().int().nonnegative(),
    blockers: z.array(z.object({ code: z.string(), message: z.string() }).strict()),
    credentials: z.array(
      z
        .object({
          reference: z.string(),
          source: z.enum(['organization_binding', 'operator_model_gateway', 'customer_connection']),
          connection: z
            .strictObject({
              name: z.string(),
              revision: z.number().int().positive().nullable(),
              field: z.string(),
              check_status: z.string(),
            })
            .optional(),
          configured: z.boolean().nullable(),
          enabled: z.boolean().nullable(),
          delivery: z.literal('not_checked'),
          purpose: z.string().nullable(),
          configured_destination: z.string().nullable(),
          destination_authorization: z.literal('not_checked'),
          live_access: z.literal('not_checked'),
        })
        .strict(),
    ),
    gateway_models: z.array(z.string()).nullable(),
    model_access: z.literal('not_checked'),
    provider_balance: z.literal('not_checked'),
    capacity_reserved: z.literal(false),
  })
  .strict();
