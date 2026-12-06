import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';

export const executionIdsSchema = z
  .object({ evaluation: resourceIdSchema, execution: resourceIdSchema })
  .strict();
export const optionalTimeoutSecondsSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(2_147_483)
  .optional();
export const watchOptionsSchema = executionIdsSchema
  .extend({
    request: resourceIdSchema.optional(),
    once: z.boolean().default(false),
    details: z.boolean().default(false),
    interval: z.coerce.number().int().min(1).max(30).default(2),
    timeout: optionalTimeoutSecondsSchema,
  })
  .strict();
