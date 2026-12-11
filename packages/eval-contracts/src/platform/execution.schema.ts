import { taskEnforcementSchema } from './task-admission/resources/profile.schema.ts';
import { z } from 'zod';
import { resourceIdSchema, canonicalJson, toJsonValue } from '@malm/contracts';
import { trialSelectionManifestSchema } from './selection/manifest.schema.ts';
import { trialSelectionBatch } from './selection/manifest.ts';
import { trialMatrixSize } from '../execution/enumerate-trials.ts';
import { hostedEvalConfigSchema } from './evaluation.schema.ts';
import { inputReferenceSchema, sha256Schema } from './inputs.schema.ts';
import { trialRecordSchema } from '../execution/trial-record.schema.ts';
import {
  executionStatusSchema,
  executionTrialProgressSchema,
  kubernetesExecutionStatusSchema,
} from './execution-status.schema.ts';
import { trialSelectionSchema } from './trial-selection.schema.ts';
import { workRequestSchema } from './work-request.schema.ts';

export * from './execution-status.schema.ts';
export * from './trial-selection.schema.ts';
export * from './work-request.schema.ts';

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
const executionShapeSchema = z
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
  .strict();
type ExecutionShape = z.infer<typeof executionShapeSchema>;
const progressDiffers = ({
  progress,
  selection_manifest,
  selected_trials,
  config_snapshot,
  resources,
}: ExecutionShape) =>
  progress !== undefined &&
  (progress.total !== (selection_manifest?.count ?? selected_trials.length) ||
    (progress.requested_concurrency !== undefined &&
      progress.requested_concurrency !== config_snapshot.settings.concurrency) ||
    (progress.effective_concurrency !== undefined &&
      progress.effective_concurrency >
        Math.min(config_snapshot.settings.concurrency, resources.concurrency)));
const frozenTrials = (
  execution: ExecutionShape,
  manifest: NonNullable<ExecutionShape['selection_manifest']>,
) =>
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
const selectionIssue = (
  execution: ExecutionShape,
): { path: string; message: string } | undefined => {
  const manifest = execution.selection_manifest;
  if (!manifest) {
    return execution.selected_trials.length
      ? undefined
      : { path: 'selected_trials', message: 'Execution requires a frozen selection.' };
  }
  if (
    manifest.config_sha256 !== canonicalJson(toJsonValue(execution.config_snapshot)).hash ||
    manifest.matrix_size !== trialMatrixSize(execution.config_snapshot)
  ) {
    return {
      path: 'selection_manifest',
      message: 'Selection differs from the frozen configuration.',
    };
  }
  return canonicalJson(toJsonValue(frozenTrials(execution, manifest))).hash !==
    canonicalJson(toJsonValue(execution.selected_trials)).hash
    ? {
        path: 'selection_manifest',
        message: 'Execution selection differs from its frozen configuration.',
      }
    : undefined;
};
export const executionSchema = executionShapeSchema.superRefine((execution, context) => {
  if (progressDiffers(execution)) {
    context.addIssue({
      code: 'custom',
      path: ['progress'],
      message: 'Progress differs from the accepted selection or concurrency allowance.',
    });
  }
  const issue = selectionIssue(execution);
  if (issue) {
    context.addIssue({ code: 'custom', path: [issue.path], message: issue.message });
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
