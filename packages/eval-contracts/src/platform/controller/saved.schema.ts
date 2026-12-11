import { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerActionClaimSchema } from './action.schema.ts';
import { controllerTrialCheckpointSchema, checkpointFileSchema } from '../checkpoint.schema.ts';
import { checkpointReferenceSchema, inputPathSchema, sha256Schema } from '../inputs.schema.ts';
import { gradeWorkRequestSchema } from '../execution.schema.ts';
import { savedCheckpointLimits } from '../capture/limits.ts';
import {
  controllerRuntimeResultSchema,
  controllerReviewerPlacementSchema,
  kubernetesControlRequestSchema,
  kubernetesStopProofSchema,
  kubernetesReleaseProofSchema,
  kubernetesAbsenceProofSchema,
} from './runtime.schema.ts';
import { trialLaunchIntentSchema, trialPodIdentitySchema } from './ownership.schema.ts';
import { trialModelCredentialSchema } from './assignment.schema.ts';
import { evalAgentSchema } from '../../config/eval-agent.schema.ts';

export const controllerSavedTrialHeadSchema = controllerActionClaimSchema
  .extend({
    protocol: z.literal('controller_saved_trial_head_v1'),
    grade_id: z.uuid(),
    trial_id: controllerTrialCheckpointSchema.shape.trial_id,
    attempt: controllerTrialCheckpointSchema.shape.attempt,
    source_sha256: sha256Schema,
    checkpoint: checkpointReferenceSchema,
    grade_sha256: sha256Schema,
    verdict: z.enum(['passed', 'failed', 'incomplete']),
    judge_state: z.object({ path: inputPathSchema, sha256: sha256Schema }).strict().optional(),
  })
  .strict();

export const controllerReviewerCaptureSchema = z
  .object({
    protocol: z.literal('controller_reviewer_capture_v1'),
    identity: trialPodIdentitySchema,
    directory: z.string().startsWith('/').max(4096),
    files: z.array(checkpointFileSchema).max(194),
    reader_stopped: z.literal(true),
  })
  .strict();

export const controllerSavedGradeReplySchema = z
  .object({
    path: z.string().startsWith('/').max(4096),
    sha256: checkpointReferenceSchema.shape.sha256,
    bytes: z.number().int().positive().max(savedCheckpointLimits.metadata),
    resources: controllerRuntimeResultSchema.shape.resources,
  })
  .strict();

export const controllerSavedReviewerSchema = z
  .object({
    protocol: z.literal('controller_saved_reviewer_v1'),
    operation: kubernetesControlRequestSchema,
    intent: trialLaunchIntentSchema,
    identity: trialPodIdentitySchema.nullable(),
    placement_requested: z.boolean(),
    launch_requested: z.boolean(),
    stop_proof: kubernetesStopProofSchema.nullable(),
    release_proof: z
      .union([
        kubernetesReleaseProofSchema,
        kubernetesReleaseProofSchema.omit({ acknowledgement_sha256: true }),
        kubernetesAbsenceProofSchema,
      ])
      .nullable(),
  })
  .strict();

const savedTrialCheckpointObjectSchema = controllerActionClaimSchema
  .extend({
    protocol: z.literal('controller_saved_trial_v1'),
    action: z.enum(['grade', 'judge']),
    source_checkpoint: checkpointReferenceSchema,
    source: controllerTrialCheckpointSchema,
    attempt: controllerTrialCheckpointSchema.shape.attempts.element,
    files: z.array(checkpointFileSchema).min(2),
  })
  .strict();

type SavedTrialCheckpoint = z.infer<typeof savedTrialCheckpointObjectSchema>;

const savedTrialRevisionInvalid = (value: SavedTrialCheckpoint) =>
  value.action === 'judge' && value.request_id === value.source.request_id
    ? value.action_revision !== value.source.action_revision
    : value.action_revision <= value.source.action_revision;

const savedTrialSourceChanged = (
  value: SavedTrialCheckpoint,
  encoded: ReturnType<typeof canonicalJson>,
) =>
  value.source_checkpoint.sha256 !== encoded.hash ||
  value.source_checkpoint.bytes !== encoded.bytes.length ||
  value.org_id !== value.source.org_id ||
  value.evaluation_id !== value.source.evaluation_id ||
  value.execution_id !== value.source.execution_id ||
  savedTrialRevisionInvalid(value) ||
  value.source.redaction_checked !== true;

const savedTrialAttemptChanged = (
  attempt: SavedTrialCheckpoint['attempt'],
  original: SavedTrialCheckpoint['attempt'],
) =>
  attempt.trial_id !== original.trial_id ||
  attempt.attempt !== original.attempt ||
  attempt.status !== original.status ||
  attempt.record !== original.record ||
  canonicalJson(toJsonValue(attempt.recovery)).hash !==
    canonicalJson(toJsonValue(original.recovery)).hash;

const savedTrialInventoryChanged = (
  value: SavedTrialCheckpoint,
  files: Map<string, z.infer<typeof checkpointFileSchema>>,
) =>
  files.size !== value.files.length ||
  value.source.files.some(
    (file) =>
      canonicalJson(toJsonValue(files.get(file.path) ?? null)).hash !==
      canonicalJson(toJsonValue(file)).hash,
  ) ||
  !value.attempt.grade ||
  !files.has(value.attempt.grade) ||
  (value.attempt.judge_state &&
    files.get(value.attempt.judge_state.path)?.sha256 !== value.attempt.judge_state.sha256);

/** A grading revision references its original capture; it never replaces task ownership or bytes. */
export const controllerSavedTrialCheckpointSchema = savedTrialCheckpointObjectSchema.superRefine(
  (value, context) => {
    const original = value.source.attempts[0];
    const encoded = canonicalJson(toJsonValue(value.source));
    const files = new Map(value.files.map((file) => [file.path, file]));
    if (
      !original ||
      savedTrialSourceChanged(value, encoded) ||
      savedTrialAttemptChanged(value.attempt, original) ||
      savedTrialInventoryChanged(value, files)
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'Saved grading must preserve its exact original native capture and bounded inventory.',
      });
    }
  },
);

const savedInvocationObjectSchema = z
  .object({
    scope: controllerActionClaimSchema,
    directory: z.string().startsWith('/').max(4096),
    source_checkpoint: checkpointReferenceSchema,
    source: controllerTrialCheckpointSchema,
    baseline: controllerSavedTrialCheckpointSchema.nullable(),
    revision: gradeWorkRequestSchema.shape.grading_revisions.element,
  })
  .strict();

type SavedInvocation = z.infer<typeof savedInvocationObjectSchema>;

const savedInvocationScopeInvalid = ({ scope, source, baseline }: SavedInvocation) =>
  scope.org_id !== source.org_id ||
  scope.evaluation_id !== source.evaluation_id ||
  scope.execution_id !== source.execution_id ||
  (scope.request_id === source.request_id
    ? scope.action_revision !== source.action_revision || baseline !== null
    : scope.action_revision <= source.action_revision);

const savedInvocationSourceInvalid = ({ revision, source, source_checkpoint }: SavedInvocation) =>
  revision.trial_id !== source.trial_id ||
  revision.attempt !== source.attempt ||
  source.redaction_checked !== true ||
  source_checkpoint.sha256 !== canonicalJson(toJsonValue(source)).hash ||
  source_checkpoint.bytes !== canonicalJson(toJsonValue(source)).bytes.length;

const savedInvocationBaselineInvalid = ({ baseline, scope, source_checkpoint }: SavedInvocation) =>
  baseline &&
  (baseline.action_revision >= scope.action_revision ||
    baseline.source_checkpoint.sha256 !== source_checkpoint.sha256 ||
    canonicalJson(toJsonValue(baseline.source)).hash !== source_checkpoint.sha256);

const controllerSavedInvocationSchema = savedInvocationObjectSchema.superRefine(
  (value, context) => {
    if (
      savedInvocationScopeInvalid(value) ||
      savedInvocationSourceInvalid(value) ||
      savedInvocationBaselineInvalid(value)
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'Saved grading requires one exact sanitized source and a fresh allocated revision.',
      });
    }
  },
);

const reviewerPlacementForeign = (
  placement: z.infer<typeof controllerReviewerPlacementSchema>,
  { scope, revision }: SavedInvocation,
) =>
  placement.scope.org_id !== scope.org_id ||
  placement.scope.execution_id !== scope.execution_id ||
  placement.scope.request_id !== scope.request_id ||
  placement.scope.controller_id !== scope.controller_id ||
  placement.scope.controller_epoch !== scope.action_revision ||
  placement.scope.trial_id !== revision.trial_id ||
  placement.scope.attempt !== revision.attempt ||
  placement.context_id !== revision.grade_id;

export const controllerSavedGradeInvocationSchema = controllerSavedInvocationSchema.safeExtend({
  protocol: z.literal('controller_saved_grade_v1'),
});

export const controllerSavedJudgeInvocationSchema = controllerSavedInvocationSchema
  .safeExtend({
    protocol: z.literal('controller_saved_judge_v1'),
    /** The reviewing agent resolved at submission; may differ from the trial's agent. */
    reviewer: evalAgentSchema,
    placement: controllerReviewerPlacementSchema,
    python: z.string().startsWith('/').max(4096),
    model_base_url: trialModelCredentialSchema.shape.base_url,
    model_nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    recovery: z
      .object({
        capture: controllerReviewerCaptureSchema,
        status: z.enum(['cancelled', 'unknown']),
      })
      .strict()
      .optional(),
  })
  .superRefine((input, context) => {
    if (reviewerPlacementForeign(input.placement, input)) {
      context.addIssue({
        code: 'custom',
        message: 'Reviewer placement must belong to the allocated saved action and grade.',
      });
    }
  });

export const controllerSavedRuntimeInvocationSchema = z.discriminatedUnion('protocol', [
  controllerSavedGradeInvocationSchema,
  controllerSavedJudgeInvocationSchema,
]);
