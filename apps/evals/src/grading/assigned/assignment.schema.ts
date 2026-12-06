import { z } from 'zod';
import { judgeStateReferenceSchema } from '../../storage/review/state-reference.schema.ts';
import {
  gradeSchema,
  runRecordSchema,
  trialRecordSchema,
  sha256Schema,
} from '@malm/eval-contracts';

export const assignedGradingSchema = z
  .object({
    execution_id: runRecordSchema.shape.execution_id,
    execution_sha256: sha256Schema,
    trials: z
      .array(
        z
          .object({
            trial_id: trialRecordSchema.shape.trial_id,
            attempt: trialRecordSchema.shape.attempt,
            trial_sha256: sha256Schema,
            grade_id: gradeSchema.shape.grade_id,
            created_at: gradeSchema.shape.created_at,
            judge_state: judgeStateReferenceSchema.optional(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict()
  .superRefine((work, context) => {
    if (
      new Set(work.trials.map((trial) => trial.trial_id)).size !== work.trials.length ||
      new Set(work.trials.map((trial) => trial.grade_id)).size !== work.trials.length
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Grading requires unique trials and revision IDs.',
      });
    }
  });

export type AssignedGrading = z.infer<typeof assignedGradingSchema>;
