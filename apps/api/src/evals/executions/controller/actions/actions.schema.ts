import { z } from 'zod';

import {
  controllerExecutionActionSchema,
  controllerPreparedImageSchema,
  executionResourcesSchema,
  hostedEvalConfigSchema,
  inputReferenceSchema,
  preparedEvalCandidateSchema,
  workRequestSchema,
  trialSelectionManifestSchema,
  controllerResultEntrySchema,
  controllerTrialVerdictSchema,
  reviewAgentsSchema,
} from '@malm/eval-contracts';

export const controllerGradingCountsSchema = z.object({
  passed: z.coerce.number().int().nonnegative(),
  failed: z.coerce.number().int().nonnegative(),
});

/** One automatic review's own saved action, resolved from its review row. */
export const controllerAutomaticReviewOwnerSchema = z
  .object({
    trial_id: z.string().min(1).max(120),
    action: controllerExecutionActionSchema,
  })
  .strict();

export const controllerReportPageRowSchema = z.object({
  trial_id: controllerResultEntrySchema.shape.trial_id,
  attempt: controllerResultEntrySchema.shape.attempt,
  status: controllerResultEntrySchema.shape.status,
  task_may_have_started: controllerResultEntrySchema.shape.task_may_have_started,
  checkpoint: controllerResultEntrySchema.shape.checkpoint,
  ordinal: controllerResultEntrySchema.shape.ordinal,
  outcome: controllerTrialVerdictSchema.nullable(),
  grading_revision: controllerResultEntrySchema.shape.grading_revision.nullable(),
  evidence_lost: z.boolean(),
});

export const controllerActionWorkRowSchema = z
  .object({
    org_id: z.uuid(),
    evaluation_id: z.uuid(),
    execution_id: z.uuid(),
    config: hostedEvalConfigSchema,
    review_agents: reviewAgentsSchema,
    plan_reviews: z.boolean().nullable(),
    input_manifest: inputReferenceSchema,
    work_request: workRequestSchema,
    selection_manifest: trialSelectionManifestSchema.nullable(),
    materialized_count: z.coerce.number().int().nonnegative(),
    materialization_complete: z.boolean(),
    resources: executionResourcesSchema,
    controller_action: controllerExecutionActionSchema.nullable(),
    automatic_review_owner: controllerAutomaticReviewOwnerSchema.nullable(),
    preparation: preparedEvalCandidateSchema.nullable(),
    prepared_image: controllerPreparedImageSchema.nullable(),
    status: z.string(),
    cancelled: z.boolean(),
    organization_live: z.boolean(),
    output_reserved_bytes: z.coerce.number().int().nonnegative(),
    output_reserved_operations: z.number().int().nonnegative(),
  })
  .strip();
