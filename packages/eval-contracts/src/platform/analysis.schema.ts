import { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { checkpointFileSchema, controllerTrialCheckpointSchema } from './checkpoint.schema.ts';
import { checkpointReferenceSchema, sha256Schema } from './inputs.schema.ts';
import { analysisReviewerSchema } from '../results/evaluation-analysis.schema.ts';
import { controllerActionClaimSchema } from './controller/action.schema.ts';
import {
  controllerExecutionCheckpointSchema,
  controllerResultEntrySchema,
} from './controller/results.schema.ts';
import {
  controllerSavedTrialCheckpointSchema,
  controllerSavedJudgeInvocationSchema,
} from './controller/saved.schema.ts';
import { controllerReviewerPlacementSchema } from './controller/runtime.schema.ts';
import { evalAgentSchema } from '../config/eval-agent.schema.ts';
import { hostedEvalConfigSchema } from './evaluation.schema.ts';
import { trialSelectionSchema } from './execution.schema.ts';

export const analysisInputLimits = {
  attempts: 500,
  bytes: 128 * 1024 ** 2,
} as const;

const analysisUnavailableAttemptSchema = z
  .object({
    trial_id: trialSelectionSchema.shape.trial_id,
    attempt: trialSelectionSchema.shape.attempt,
    ordinal: z.number().int().nonnegative(),
    status: controllerResultEntrySchema.shape.status,
  })
  .strict();

export const analysisInventorySchema = z
  .object({
    source_sha256: sha256Schema,
    captured_attempts: z.number().int().nonnegative().max(analysisInputLimits.attempts),
    unavailable_attempts: z.number().int().nonnegative().max(analysisInputLimits.attempts),
    files: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative().max(analysisInputLimits.bytes),
    sha256: sha256Schema,
    unavailable: z
      .array(analysisUnavailableAttemptSchema)
      .max(analysisInputLimits.attempts)
      .refine(
        (attempts) =>
          new Set(attempts.map((attempt) => `${attempt.trial_id}/${String(attempt.attempt)}`))
            .size === attempts.length,
        'Unavailable attempts must be unique.',
      ),
  })
  .strict()
  .refine(
    (inventory) =>
      inventory.captured_attempts + inventory.unavailable_attempts <=
        analysisInputLimits.attempts &&
      inventory.unavailable.length === inventory.unavailable_attempts,
    'Captured and unavailable attempts must match the selected attempt inventory.',
  );

export const analysisSourceSchema = z.enum(['finalized', 'ready']);

const analysisReadyTrialSchema = z
  .object({
    trial_id: trialSelectionSchema.shape.trial_id,
    attempt: trialSelectionSchema.shape.attempt,
    checkpoint_sha256: sha256Schema,
    grading_checkpoint_sha256: sha256Schema.nullable(),
  })
  .strict();

const analysisReadyUnavailableSchema = z
  .object({
    trial_id: trialSelectionSchema.shape.trial_id,
    reason: z.enum(['running', 'not_released', 'not_sanitized', 'no_attempt']),
  })
  .strict();

export const analysisReadySelectionSchema = z
  .object({
    source: z.literal('ready'),
    selected: z.number().int().nonnegative().max(analysisInputLimits.attempts),
    total: z.number().int().positive(),
    sha256: sha256Schema,
    trials: z.array(analysisReadyTrialSchema).max(analysisInputLimits.attempts),
    unavailable: z.array(analysisReadyUnavailableSchema).max(analysisInputLimits.attempts),
  })
  .strict()
  .refine(
    (selection) =>
      selection.selected === selection.trials.length && selection.selected <= selection.total,
    'Ready selection counts must match the selected trials.',
  );

/**
 * A frozen ready-trial source: the FOUND-67 selection block is its identity, and every selected trial
 * carries the exact acknowledged attempt entry the analyst may cite. It is intentionally partial and
 * never claims a closed selection, so it cannot be confused with a finalized parent manifest.
 */
export const analysisReadySourceSchema = z
  .object({
    kind: z.literal('ready'),
    scope: controllerActionClaimSchema,
    selection: analysisReadySelectionSchema,
    entries: z.array(controllerResultEntrySchema).min(1).max(analysisInputLimits.attempts),
  })
  .strict()
  .superRefine((source, context) => {
    const { selection } = source;
    const problem = (message: string, path: (string | number)[]) => {
      context.addIssue({ code: 'custom', message, path });
    };
    if (
      selection.selected !== selection.trials.length ||
      selection.selected !== source.entries.length
    ) {
      problem('A ready source needs exactly one entry per selected trial.', ['entries']);
      return;
    }
    if (canonicalJson(toJsonValue(selection.trials)).hash !== selection.sha256) {
      problem('The ready selection digest must cover its exact selected trials.', ['selection']);
    }
    if (new Set(selection.trials.map((trial) => trial.trial_id)).size !== selection.trials.length) {
      problem('A ready source selects each trial at most once.', ['selection']);
    }
    for (const [index, entry] of source.entries.entries()) {
      const trial = selection.trials[index];
      const revision = entry.grading_revision;
      if (
        !trial ||
        (revision &&
          (revision.org_id !== source.scope.org_id ||
            revision.evaluation_id !== source.scope.evaluation_id ||
            revision.execution_id !== source.scope.execution_id ||
            revision.action_revision > source.scope.action_revision)) ||
        entry.trial_id !== trial.trial_id ||
        entry.attempt !== trial.attempt ||
        entry.checkpoint?.sha256 !== trial.checkpoint_sha256 ||
        (entry.grading_revision?.checkpoint.sha256 ?? null) !== trial.grading_checkpoint_sha256
      ) {
        problem(
          'Ready source entries must preserve the selected trials, checkpoints and grading revisions of this execution.',
          ['entries', index],
        );
      }
    }
  });

const analysisIdentityScopeSchema = controllerActionClaimSchema.pick({
  request_id: true,
  org_id: true,
  evaluation_id: true,
  execution_id: true,
});
export const analysisSourceIdentitySchema = analysisIdentityScopeSchema.extend({
  sha256: sha256Schema,
});
type AnalysisIdentityScope = z.infer<typeof analysisIdentityScopeSchema>;

/**
 * One owner for a stored or prepared analysis source identity. A finalized source is identified by its
 * checkpoint hash and request; a ready source by its frozen selection digest and scope. A finalized
 * preparation manifest is itself the immutable source, so its canonical hash is the digest.
 */
export const analysisSourceIdentity = (
  source:
    | { checkpoint: { sha256: string }; manifest: AnalysisIdentityScope }
    | { kind: 'ready'; scope: AnalysisIdentityScope; selection: { sha256: string } }
    | AnalysisIdentityScope,
): z.infer<typeof analysisSourceIdentitySchema> => {
  if ('kind' in source) {
    return {
      sha256: source.selection.sha256,
      request_id: source.scope.request_id,
      org_id: source.scope.org_id,
      evaluation_id: source.scope.evaluation_id,
      execution_id: source.scope.execution_id,
    };
  }
  if ('manifest' in source) {
    return {
      sha256: source.checkpoint.sha256,
      request_id: source.manifest.request_id,
      org_id: source.manifest.org_id,
      evaluation_id: source.manifest.evaluation_id,
      execution_id: source.manifest.execution_id,
    };
  }
  return {
    sha256: canonicalJson(toJsonValue(source)).hash,
    request_id: source.request_id,
    org_id: source.org_id,
    evaluation_id: source.evaluation_id,
    execution_id: source.execution_id,
  };
};

export const analysisCapturedTrialSchema = z
  .object({
    directory: z.string().regex(/^source-[0-9]+$/u),
    entry: controllerResultEntrySchema,
    source: controllerTrialCheckpointSchema,
    baseline: controllerSavedTrialCheckpointSchema.nullable(),
  })
  .strict();
export const analysisPreparationSchema = z
  .object({
    protocol: z.literal('analysis_prepare_v1'),
    directory: z.string().startsWith('/').max(4096),
    analysis_id: z.uuid(),
    source_sha256: sha256Schema,
    settings_sha256: sha256Schema,
    reviewer_index: z.number().int().min(0).max(7),
    /** The agent that runs the analysis, resolved at admission; it may differ from `config.agents[reviewer_index]`. */
    reviewer: evalAgentSchema,
    source: z.union([controllerExecutionCheckpointSchema, analysisReadySourceSchema]),
    config: hostedEvalConfigSchema,
    trials: z.array(analysisCapturedTrialSchema).min(1).max(analysisInputLimits.attempts),
    unavailable: z.array(controllerResultEntrySchema).max(analysisInputLimits.attempts),
    /** Absent on frozen inputs created before the verified inventory contract. */
    inventory: analysisInventorySchema.optional(),
  })
  .strict();
export const analysisExecutionSchema = analysisPreparationSchema
  .extend({
    protocol: z.literal('analysis_execute_v1'),
    input_sha256: sha256Schema,
    python: z.string().startsWith('/'),
    placement: controllerReviewerPlacementSchema,
    model_base_url: z.url(),
    model_nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    recovery: controllerSavedJudgeInvocationSchema.shape.recovery,
  })
  .strict()
  .refine((input) => {
    const identity = analysisSourceIdentity(input.source);
    return (
      input.placement.scope.org_id === identity.org_id &&
      input.placement.scope.execution_id === identity.execution_id &&
      input.placement.scope.request_id === input.analysis_id &&
      input.trials.some(
        (trial) =>
          trial.entry.trial_id === input.placement.scope.trial_id &&
          trial.entry.attempt === input.placement.scope.attempt,
      )
    );
  }, 'Analysis reviewer placement must belong to this exact tenant, request and source attempt.');

export const analysisAllowance = { calls: 16, tokens: 524288 } as const;
export const analysisRequestSchema = z
  .object({
    request_id: z.uuid(),
    baseline_sha256: sha256Schema,
    settings_sha256: sha256Schema,
    reviewer_index: z.number().int().min(0).max(7).default(0),
    replaces_existing: z.boolean().default(false),
  })
  .strict();
export const analysisPreviewQuerySchema = z
  .object({
    source: analysisSourceSchema.default('finalized'),
    reviewer_index: z.coerce
      .number()
      .pipe(analysisRequestSchema.shape.reviewer_index.unwrap())
      .default(0),
    include_inventory: z
      .union([z.boolean(), z.literal('true'), z.literal('false'), z.literal('1'), z.literal('0')])
      .transform((value) => value === true || value === 'true' || value === '1')
      .default(false),
  })
  .strict();
export const analysisStatusSchema = z
  .object({
    id: z.uuid(),
    evaluation_id: z.uuid(),
    execution_id: z.uuid(),
    source_request_id: z.uuid(),
    source_sha256: sha256Schema,
    is_source_current: z.boolean(),
    is_settings_current: z.boolean(),
    settings_sha256: sha256Schema,
    reviewer: analysisReviewerSchema,
    status: z.enum([
      'queued',
      'preparing',
      'running',
      'completed',
      'error',
      'cancelled',
      'recovery_required',
    ]),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
    finished_at: z.iso.datetime().nullable(),
    cancel_requested_at: z.iso.datetime().nullable(),
    released_at: z.iso.datetime().nullable(),
    message: z.string().nullable(),
    reused_analysis_id: z.uuid().nullable(),
    output: checkpointReferenceSchema.nullable(),
  })
  .strict();
/**
 * The analysis status plus the private browser link. The API adds `view_url` only
 * for a caller that opts in with `malm-analysis-view: 1`, so released strict CLI
 * parsers keep accepting the unchanged `analysisStatusSchema` response. It is optional
 * because an older API ignores the header and omits it.
 */
export const analysisStatusViewSchema = analysisStatusSchema.extend({
  view_url: z.url().nullable().optional(),
});
export const analysisPreviewSchema = z
  .object({
    evaluation_id: z.uuid(),
    execution_id: z.uuid(),
    source_request_id: z.uuid(),
    baseline_sha256: sha256Schema,
    settings_sha256: sha256Schema,
    reviewer_index: analysisRequestSchema.shape.reviewer_index,
    reviewer: analysisReviewerSchema,
    trial_count: z.number().int().positive(),
    model_allowance: z.object({ calls: z.literal(16), tokens: z.literal(524288) }).strict(),
    not_checked: z.array(z.string()),
    inventory: analysisInventorySchema.optional(),
    ready_selection: analysisReadySelectionSchema.optional(),
  })
  .strict();
export const analysisArtifactLimits = {
  bytes: 192 * 1024 ** 2,
  files: 1024,
  metadata: 1024 ** 2,
} as const;

export const analysisCheckpointSchema = z
  .object({
    protocol: z.literal('evaluation_analysis_v1'),
    org_id: z.uuid(),
    evaluation_id: z.uuid(),
    execution_id: z.uuid(),
    analysis_id: z.uuid(),
    source_request_id: z.uuid(),
    source_sha256: sha256Schema,
    input_sha256: sha256Schema,
    settings_sha256: sha256Schema,
    status: z.enum(['completed', 'error', 'cancelled']),
    files: z.array(checkpointFileSchema).min(1).max(analysisArtifactLimits.files),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.files.map((file) => file.path)).size === value.files.length &&
      value.files.reduce((sum, file) => sum + file.bytes, 0) <= analysisArtifactLimits.bytes,
    'Analysis output must have one bounded, unambiguous artifact inventory.',
  );

export const analysisOverviewSchema = z
  .object({
    latest: analysisStatusSchema.nullable(),
    matching_success: analysisStatusSchema.nullable(),
  })
  .strict();
