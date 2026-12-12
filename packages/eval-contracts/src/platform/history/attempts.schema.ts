import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import { checkpointReferenceSchema } from '../inputs.schema.ts';
import { executionStatusSchema } from '../execution-status.schema.ts';

export const trialAttemptHistoryQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.coerce.number().int().min(0).max(2147483647).default(0),
  })
  .strict();
export const trialAttemptSummarySchema = z
  .object({
    attempt: z.number().int().positive().max(2147483647),
    request_id: resourceIdSchema,
    status: executionStatusSchema,
    checkpoint: checkpointReferenceSchema.omit({ key: true }).nullable(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
    released_at: z.iso.datetime().nullable(),
  })
  .strict();
export const trialAttemptHistorySchema = z
  .object({
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    execution_id: resourceIdSchema,
    trial_id: z.string().min(1).max(120),
    items: z.array(trialAttemptSummarySchema).max(100),
    next_cursor: z.number().int().positive().max(2147483647).nullable(),
  })
  .strict();
