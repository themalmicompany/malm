import {
  executionListQuerySchema,
  trialAttemptHistoryQuerySchema,
  trialRecordSchema,
  executionTrialQuerySchema,
} from '@malm/eval-contracts';
import { z } from 'zod';
import { executionIdsSchema } from '../execution/execution.schema.ts';

export const executionListOptionsSchema = executionListQuerySchema.safeExtend({
  evaluation: z.uuid(),
});

export const trialOptionsSchema = executionIdsSchema
  .extend(executionTrialQuerySchema.shape)
  .strict();

export const attemptOptionsSchema = executionIdsSchema
  .extend({
    trial: trialRecordSchema.shape.trial_id.max(120),
    ...trialAttemptHistoryQuerySchema.shape,
  })
  .strict();

export const gradeOptionsSchema = attemptOptionsSchema
  .extend({
    attempt: trialAttemptHistoryQuerySchema.shape.cursor.unwrap().positive(),
  })
  .strict();
