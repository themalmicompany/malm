import { z } from 'zod';
import { sha256Schema, trialAttemptHistorySchema } from '@malm/eval-contracts';
import { executionOnlyParamsSchema } from '../executions/records.schema.ts';
export const artifactParamsSchema = executionOnlyParamsSchema
  .extend({
    index: z.coerce.number().int().min(0),
  })
  .strict();
export const attemptDownloadParamsSchema = executionOnlyParamsSchema.extend({
  trialId: trialAttemptHistorySchema.shape.trial_id,
  attempt: z.coerce.number().int().min(1).max(2147483647),
});
export const attemptArtifactParamsSchema = attemptDownloadParamsSchema.extend({
  index: artifactParamsSchema.shape.index,
});
export const controllerSavedParamsSchema = attemptDownloadParamsSchema.extend({
  gradeId: z.uuid(),
});
export const controllerSavedArtifactParamsSchema = controllerSavedParamsSchema.extend({
  index: artifactParamsSchema.shape.index,
});
export const reportFileParamsSchema = executionOnlyParamsSchema
  .extend({ '*': z.string().min(1) })
  .strict();
export const savedResultQuerySchema = z.object({ baseline: sha256Schema.optional() }).strict();
