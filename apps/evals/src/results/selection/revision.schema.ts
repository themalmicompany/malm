import { z } from 'zod';
import { judgeStateReferenceSchema } from '../../storage/review/state-reference.schema.ts';
import { gradeSchema, trialRecordSchema } from '@malm/eval-contracts';

export const resultRevisionSelectionSchema = z
  .array(
    trialRecordSchema
      .pick({
        trial_id: true,
        attempt: true,
      })
      .extend({
        grade_id: gradeSchema.shape.grade_id.nullable(),
        judge_state: judgeStateReferenceSchema.optional(),
      })
      .strict(),
  )
  .min(1)

  .refine(
    (trials) => new Set(trials.map((trial) => trial.trial_id)).size === trials.length,
    'A result revision must select each trial exactly once.',
  );

export type ResultRevisionSelection = z.infer<typeof resultRevisionSelectionSchema>;
