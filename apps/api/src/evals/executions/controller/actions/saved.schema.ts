import { z } from 'zod';
import {
  checkpointReferenceSchema,
  gradeWorkRequestSchema,
  controllerSavedTrialHeadSchema,
  sha256Schema,
  controllerActionClaimSchema,
  executionResourcesSchema,
  controllerSavedReviewerSchema,
} from '@malm/eval-contracts';

export const controllerSavedCandidateSchema = controllerActionClaimSchema.extend({
  resources: executionResourcesSchema,
});
export const automaticJudgeCandidateSchema = controllerActionClaimSchema.extend({
  trial_id: z.string().min(1).max(120),
  recovering: z.boolean(),
});

export const controllerSavedWorkSchema = gradeWorkRequestSchema.shape.grading_revisions.element
  .extend({
    native_checkpoint: checkpointReferenceSchema,
    baseline_checkpoint: checkpointReferenceSchema.nullable(),
    state: z.enum(['queued', 'requested', 'verified', 'failed', 'cancelled', 'unknown']),
    request_sha256: sha256Schema.nullable(),
    checkpoint: checkpointReferenceSchema.nullable(),
    outcome: controllerSavedTrialHeadSchema.nullable(),
    reviewer: controllerSavedReviewerSchema.nullable(),
    model_budget: z.record(z.string(), z.unknown()),
  })
  .strict();

export const controllerReviewerRowSchema = controllerSavedWorkSchema.pick({
  trial_id: true,
  attempt: true,
  grade_id: true,
  state: true,
  reviewer: true,
  checkpoint: true,
  request_sha256: true,
});
