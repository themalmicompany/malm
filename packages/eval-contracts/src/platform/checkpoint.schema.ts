import { nativeCheckpointLimits, savedCheckpointLimits } from './capture/limits.ts';
import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import { inputPathSchema, sha256Schema, checkpointReferenceSchema } from './inputs.schema.ts';
export { checkpointReferenceSchema } from './inputs.schema.ts';
import { workerScopeSchema } from './worker.schema.ts';
import { controllerScopeSchema } from './controller/ownership.schema.ts';
import { controllerFailureCauseSchema } from './controller/failure.schema.ts';
import { trialRecordSchema } from '../execution/trial-record.schema.ts';
import type { runRecordSchema } from '../execution/run-record.schema.ts';
import type { evaluationTraceArtifactSchema } from '../results/evaluation-trace-artifact.schema.ts';

export const checkpointRecoveryPartSchema = z.enum(['outcome', 'trace', 'diagnostic']);
const recoveryReferenceSchema = z.object({ path: inputPathSchema, sha256: sha256Schema }).strict();
export const checkpointStartupFailureSchema = z.object({
  id: z.uuid(),
  trial_name: z.string(),
  started_at: z.iso.datetime(),
  finished_at: z.iso.datetime(),
  exception_info: z.object({
    exception_type: z.string().min(1).max(512),
    exception_message: z.string().min(1).max(4096),
  }),
  agent_setup: z.null(),
  agent_execution: z.null(),
  agent_result: z.null(),
  step_results: z.null(),
});
export const checkpointStartupFailureMatches = (
  trial: z.infer<typeof trialRecordSchema>,
  failure: z.infer<typeof checkpointStartupFailureSchema>,
) =>
  ['failed', 'cancelled'].includes(trial.status) &&
  failure.id === trial.harbor_trial_id &&
  failure.trial_name === `${trial.trial_id}__a${String(trial.attempt)}` &&
  trial.finished_at !== undefined &&
  Date.parse(failure.finished_at) >= Date.parse(failure.started_at) &&
  Date.parse(failure.finished_at) <= Date.parse(trial.finished_at);
const publicRecoveryTraceSchema = z
  .object({ kind: z.literal('public_trace'), file: recoveryReferenceSchema })
  .strict();
const frozenRecoveryTraceSchema = z
  .object({
    kind: z.literal('frozen_trajectory'),
    file: recoveryReferenceSchema,
    manifest: recoveryReferenceSchema,
  })
  .strict();
export const checkpointRecoveryTraceSchema = z.discriminatedUnion('kind', [
  publicRecoveryTraceSchema,
  frozenRecoveryTraceSchema,
]);
export const checkpointRecoveryJsonLimit = 1024 ** 2;
export const checkpointRecoveryEnvelopeSchema = z
  .object({
    schema_version: z.literal(1),
    execution_id: resourceIdSchema,
    trial_id: trialRecordSchema.shape.trial_id,
    attempt: trialRecordSchema.shape.attempt,
    owner_epoch: z.number().int().positive(),
    harbor_trial_id: z.uuid().nullable(),
    execution_sha256: sha256Schema,
    record_sha256: sha256Schema,
    native_status: trialRecordSchema.shape.status,
    finished_at: z.iso.datetime().nullable(),
    diagnostic: z
      .object({
        failure_code: z.string().startsWith('EVAL_').nullable(),
        failure_stage: z
          .enum(['readiness', 'initialization', 'task-preparation', 'execution', 'finalization'])
          .nullable(),
      })
      .strict(),
    trace: checkpointRecoveryTraceSchema.nullable(),
    startup_failure: recoveryReferenceSchema.optional(),
    missing: z.array(checkpointRecoveryPartSchema).max(3),
  })
  .strict();
export const checkpointRecoverySchema = z
  .object({
    status: z.enum(['not_started', 'complete', 'incomplete']),
    envelope: inputPathSchema.nullable(),
    missing: z.array(checkpointRecoveryPartSchema).max(3),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      new Set(value.missing).size !== value.missing.length ||
      (value.status === 'not_started' && (value.envelope !== null || value.missing.length !== 0)) ||
      (value.status !== 'not_started' && value.envelope === null) ||
      (value.status === 'complete' && value.missing.length !== 0) ||
      (value.status === 'incomplete' && value.missing.length === 0)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Recovery completeness must match its retained envelope and missing evidence.',
      });
    }
  });
export const checkpointAttemptStarted = (trial: z.infer<typeof trialRecordSchema>) =>
  Boolean(
    trial.harbor_trial_id || trial.started_at || ['running', 'completed'].includes(trial.status),
  );
export const checkpointRecoveryMissing = (
  trial: z.infer<typeof trialRecordSchema>,
  hasRequiredEvidence: boolean,
): z.infer<typeof checkpointRecoveryPartSchema>[] => [
  ...(!['completed', 'failed', 'cancelled'].includes(trial.status) || !trial.finished_at
    ? [checkpointRecoveryPartSchema.parse('outcome')]
    : []),
  ...(!hasRequiredEvidence ? [checkpointRecoveryPartSchema.parse('trace')] : []),
  ...(!trial.harbor_trial_id ? [checkpointRecoveryPartSchema.parse('diagnostic')] : []),
];
export const checkpointNativeDiagnostic = (execution: z.infer<typeof runRecordSchema>) => ({
  failure_code: execution.failure?.code ?? null,
  failure_stage: execution.failure?.stage ?? null,
});
export const checkpointRecoveryTrajectorySchema = z.object({
  schema_version: z.string().startsWith('ATIF-'),
  steps: z.array(
    z.object({
      source: z.string(),
      message: z.union([z.string(), z.array(z.json())]).optional(),
      tool_calls: z.array(z.json()).optional(),
    }),
  ),
});
export const checkpointPublicTraceUsable = (trace: z.infer<typeof evaluationTraceArtifactSchema>) =>
  !trace.truncated &&
  trace.steps.every(
    (step) =>
      !step.message?.truncated &&
      step.tool_calls.every(
        (call) =>
          !call.input.truncated && call.outputs.every((output) => !output.content?.truncated),
      ) &&
      step.outputs.every((output) => !output.content?.truncated),
  ) &&
  trace.steps.some(
    (step) =>
      step.source === 'agent' && (Boolean(step.message?.value) || step.tool_calls.length > 0),
  );
export const checkpointFrozenTraceUsable = (
  trace: z.infer<typeof checkpointRecoveryTrajectorySchema>,
) =>
  trace.steps.some(
    (step) =>
      step.source === 'agent' &&
      (Boolean(step.message?.length) || Boolean(step.tool_calls?.length)),
  );

export const checkpointFileSchema = z
  .object({
    path: inputPathSchema,
    bytes: z.number().int().nonnegative(),
    sha256: sha256Schema,
  })
  .strict();
export const checkpointAttemptSchema = trialRecordSchema
  .pick({
    trial_id: true,
    attempt: true,
    status: true,
  })
  .extend({
    record: inputPathSchema,
    grade: inputPathSchema.nullable(),
    /** Why a started attempt ended failed; absent for a completed capture. */
    failure: controllerFailureCauseSchema.optional(),
    judge_state: recoveryReferenceSchema.optional(),
    recovery: checkpointRecoverySchema.default({
      status: 'not_started',
      envelope: null,
      missing: [],
    }),
  })
  .strict();
const checkpointContentsSchema = z
  .object({
    schema_version: z.literal(1),
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    action_revision: z.number().int().positive(),
    sequence: z.number().int().positive(),
    status: z.enum([
      'preparing',
      'running',
      'finalizing',
      'completed',
      'failed',
      'cancelled',
      'unknown',
    ]),
    config_sha256: sha256Schema,
    input_sha256: sha256Schema,
    preparation_sha256: sha256Schema,
    release_hash: sha256Schema,
    redaction_checked: z.literal(true).optional(),
    ephemeral_redaction_sha256: z.array(sha256Schema).optional(),
    attempts: z.array(checkpointAttemptSchema).min(1),
    files: z.array(checkpointFileSchema).min(2),
  })
  .strict();

const checkCheckpointInventory =
  (limits: typeof nativeCheckpointLimits) =>
  (value: z.infer<typeof checkpointContentsSchema>, context: z.RefinementCtx) => {
    const paths = new Set(value.files.map((file) => file.path));
    const trials = new Set(value.attempts.map((trial) => trial.trial_id));
    if (
      paths.size !== value.files.length ||
      (value.ephemeral_redaction_sha256 !== undefined &&
        (!value.redaction_checked ||
          new Set(value.ephemeral_redaction_sha256).size !==
            value.ephemeral_redaction_sha256.length)) ||
      trials.size !== value.attempts.length ||
      value.files.some((file) => file.path === 'execution.json' && file.bytes > limits.execution) ||
      !paths.has('execution.json') ||
      value.attempts.some(
        (trial) =>
          trial.record !==
            `trials/${trial.trial_id}/attempts/${String(trial.attempt)}/trial.json` ||
          !paths.has(trial.record) ||
          (trial.grade !== null && !paths.has(trial.grade)) ||
          (trial.judge_state !== undefined &&
            !value.files.some(
              (file) =>
                file.path === trial.judge_state?.path && file.sha256 === trial.judge_state.sha256,
            )) ||
          (trial.recovery.envelope !== null &&
            (trial.recovery.envelope !== trial.record.replace(/trial\.json$/u, 'recovery.json') ||
              !paths.has(trial.recovery.envelope))),
      )
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Checkpoint inventory must be unique and include every declared record.',
      });
    }
  };

const checkpointSchema = (limits: typeof nativeCheckpointLimits) =>
  workerScopeSchema
    .extend({
      worker_id: resourceIdSchema,
      ...checkpointContentsSchema.shape,
    })
    .strict()
    .superRefine(checkCheckpointInventory(limits));
export const workerCheckpointSchema = checkpointSchema(nativeCheckpointLimits);
export const workerSavedCheckpointBaseSchema = checkpointSchema(savedCheckpointLimits);
export const controllerTrialCheckpointSchema = controllerScopeSchema
  .extend({
    ...checkpointContentsSchema.shape,
    protocol: z.literal('trial_capture_v1'),
    // Native recovery envelopes retain this field; it must name the controller epoch.
    owner_epoch: z.number().int().positive(),
  })
  .strict()
  .superRefine(checkCheckpointInventory(nativeCheckpointLimits))
  .superRefine((value, context) => {
    if (
      value.owner_epoch !== value.controller_epoch ||
      value.attempts.length !== 1 ||
      value.attempts[0]?.trial_id !== value.trial_id ||
      value.attempts[0].attempt !== value.attempt
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Capture must match its one owned attempt and epoch.',
      });
    }
  });
export const workerCaptureReceiptSchema = workerScopeSchema
  .extend({
    sequence: z.number().int().nonnegative(),
    sha256: sha256Schema.nullable(),
    checkpoint: checkpointReferenceSchema.nullable(),
    cancel_requested: z.boolean(),
    capture_complete: z.boolean().default(false),
  })
  .strict();
