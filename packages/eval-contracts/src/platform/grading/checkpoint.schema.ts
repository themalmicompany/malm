import { z } from 'zod';
import { workerSavedCheckpointBaseSchema, checkpointFileSchema } from '../checkpoint.schema.ts';
import { gradeWorkRequestSchema } from '../execution.schema.ts';

export const workerGradeCheckpointSchema = workerSavedCheckpointBaseSchema.safeExtend({
  kind: z.literal('grade'),
  source_owner_epoch: z.number().int().positive(),
  baseline: gradeWorkRequestSchema.shape.baseline,
  result_revision: z.uuid().optional(),
  status: z.enum(['completed', 'failed', 'cancelled']),
});

export const checkpointResultManifestSchema = z
  .object({
    revision: z.uuid(),
    execution_id: z.string(),
    trials: z.array(
      z
        .object({
          trial_id: z.string(),
          attempt: z.number().int().positive(),
          grade_id: z.uuid().nullable(),
        })
        .strict(),
    ),
    files: z.array(checkpointFileSchema.omit({ bytes: true })),
  })
  .strict();
