import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import { trialSelectionManifestSchema } from './selection/manifest.schema.ts';
import { executionIssues } from './execution-issues.ts';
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
import type { EvalAuthMethod } from '../config/eval-agent.schema.ts';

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
/** The credential this agent used: its own plan when the execution ran it, else its provider key. */
export const agentAuthMethod = (
  agent: { kind: string },
  plans: readonly ExecutionPlan[],
): EvalAuthMethod => {
  const plan = agentPlan(agent);
  return plan !== undefined && plans.includes(plan) ? plan : 'api-key';
};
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
    for (const issue of executionIssues(execution)) {
      context.addIssue({ code: 'custom', ...issue });
    }
  });
