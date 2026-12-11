import { z } from 'zod';
import { trialSelectionSchema } from '../execution.schema.ts';
import { executionStatusSchema } from '../execution-status.schema.ts';
import { checkpointReferenceSchema, sha256Schema } from '../inputs.schema.ts';

export const executionTrialQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(120).default(''),
  })
  .strict();
export const executionTrialSummarySchema = trialSelectionSchema
  .extend({
    status: executionStatusSchema,
    is_retained: z.boolean(),
    checkpoint: checkpointReferenceSchema.omit({ key: true }).nullable(),
  })
  .strict();
export const executionTrialPageSchema = z
  .object({
    org_id: z.uuid(),
    evaluation_id: z.uuid(),
    execution_id: z.uuid(),
    items: z.array(executionTrialSummarySchema).max(100),
    next_cursor: z.string().min(1).max(120).nullable(),
    selection_sha256: sha256Schema.optional(),
    materialization: z
      .object({
        total: z.number().int().positive(),
        cursor: z.number().int().nonnegative(),
        complete: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();
