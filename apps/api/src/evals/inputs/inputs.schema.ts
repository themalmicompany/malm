import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import { inputReferenceSchema, inputUploadPlanSchema } from '@malm/eval-contracts';

export const uploadStateSchema = inputUploadPlanSchema;
export const inputRowSchema = z.object({
  revision: z.number().int().positive(),
  inputs: inputReferenceSchema.nullable(),
  upload_state: uploadStateSchema.nullable(),
  upload_bytes: z.coerce.number().int().nonnegative(),
  upload_operations: z.number().int().nonnegative(),
});
export const inputReferenceRowSchema = inputRowSchema.pick({
  revision: true,
  inputs: true,
});
export const uploadParamsSchema = z.object({
  orgId: resourceIdSchema,
  evaluationId: resourceIdSchema,
  planId: resourceIdSchema,
  index: z.coerce.number().int().min(0),
});
export const planParamsSchema = uploadParamsSchema.omit({ index: true });
export const inputParentParamsSchema = planParamsSchema.omit({ planId: true });
export const inputDownloadParamsSchema = uploadParamsSchema.omit({ planId: true });
export const evaluationRevisionRowSchema = z.object({
  revision: z.coerce.number().int().positive(),
});
export const uploadResourceParamsSchema = z
  .object({ orgId: resourceIdSchema, uploadId: resourceIdSchema })
  .strict();
export const uploadResourceArtifactParamsSchema = uploadResourceParamsSchema.extend({
  index: z.coerce.number().int().min(0),
});
