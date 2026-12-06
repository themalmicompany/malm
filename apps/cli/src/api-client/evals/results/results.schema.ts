import { resourceIdSchema } from '@malm/contracts';
import { z } from 'zod';
import { executionIdsSchema, optionalTimeoutSecondsSchema } from '../execution/execution.schema.ts';
import { controllerInteractiveReportFileSchema, trialRecordSchema } from '@malm/eval-contracts';
export const interactiveReportResponseSchema = z
  .object({ file: controllerInteractiveReportFileSchema.nullable() })
  .strict();
export const resultOptionsSchema = executionIdsSchema
  .extend({
    check: z.boolean().default(false),
    timeout: optionalTimeoutSecondsSchema,
  })
  .strict();
export const downloadOptionsSchema = executionIdsSchema
  .extend({
    output: z.string().min(1),
    trial: trialRecordSchema.shape.trial_id.max(120).optional(),
    attempt: z.coerce.number().int().min(1).max(2147483647).optional(),
    timeout: optionalTimeoutSecondsSchema,
  })
  .strict()
  .refine((query) => (query.trial === undefined) === (query.attempt === undefined));

export const reportPointerSchema = z.object({ revision: resourceIdSchema }).strict();
