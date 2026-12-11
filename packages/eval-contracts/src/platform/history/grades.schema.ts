import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import { sha256Schema, checkpointReferenceSchema } from '../inputs.schema.ts';
import { executionStatusSchema } from '../execution-status.schema.ts';
import { trialAttemptHistorySchema } from './attempts.schema.ts';

export const trialGradeSummarySchema = z
  .object({
    revision: z.number().int().positive().max(2147483647),
    request_id: resourceIdSchema,
    grade_id: resourceIdSchema,
    /** Null for the run's own grade; a saved grade names the report it started from. */
    baseline_sha256: sha256Schema.nullable(),
    status: executionStatusSchema,
    created_at: z.iso.datetime(),
    checkpoint: checkpointReferenceSchema.omit({ key: true }).nullable(),
  })
  .strict();
export const trialGradeHistorySchema = trialAttemptHistorySchema.extend({
  attempt: z.number().int().positive().max(2147483647),
  items: z.array(trialGradeSummarySchema).max(100),
});
