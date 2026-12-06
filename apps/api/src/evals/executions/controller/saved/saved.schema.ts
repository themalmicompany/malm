import { z } from 'zod';
import {
  controllerActionClaimSchema,
  controllerSavedTrialHeadSchema,
  sha256Schema,
  trialRecordSchema,
  controllerSavedReviewerSchema,
} from '@malm/eval-contracts';

export const controllerSavedIntentSchema = z
  .object({
    scope: controllerActionClaimSchema,
    artifact_sha256: sha256Schema,
    trial_id: trialRecordSchema.shape.trial_id,
    grade_id: z.uuid(),
    invocation_sha256: sha256Schema,
    unit: z.string().regex(/^malm-saved-grade-[a-f0-9]{32}(?:-[a-f0-9]{32})?$/u),
  })
  .strict();

export const controllerSavedVerifiedSchema = controllerSavedIntentSchema
  .extend({ head: controllerSavedTrialHeadSchema })
  .strict();

export const controllerReviewerPlanSchema = controllerSavedReviewerSchema.pick({
  operation: true,
  intent: true,
});
