import { z } from 'zod';
import {
  checkpointReferenceSchema,
  trialAttemptHistorySchema,
  trialAttemptSummarySchema,
} from '@malm/eval-contracts';
import { resourceIdSchema } from '@malm/contracts';
import { executionParamsSchema } from '../records.schema.ts';

export const trialHistoryParamsSchema = executionParamsSchema
  .omit({ evaluationId: true })
  .extend({ trialId: trialAttemptHistorySchema.shape.trial_id })
  .strict();
export const trialHistoryScopeSchema = trialHistoryParamsSchema.extend({
  evaluationId: executionParamsSchema.shape.evaluationId,
});
export const trialGradeParamsSchema = trialHistoryParamsSchema.extend({
  attempt: z.coerce.number().int().positive().max(2147483647),
});
export const trialGradeResourceParamsSchema = trialGradeParamsSchema
  .extend({ gradeId: resourceIdSchema })
  .strict();
export const trialAttemptRowSchema = trialAttemptSummarySchema
  .extend({
    checkpoint: checkpointReferenceSchema.nullable(),
    created_at: z.date().transform((value) => value.toISOString()),
    updated_at: z.date().transform((value) => value.toISOString()),
    released_at: z
      .date()
      .nullable()
      .transform((value) => value?.toISOString() ?? null),
  })
  .strip()
  .transform(({ checkpoint, ...row }) => ({
    ...row,
    checkpoint: checkpoint ? { sha256: checkpoint.sha256, bytes: checkpoint.bytes } : null,
  }));
