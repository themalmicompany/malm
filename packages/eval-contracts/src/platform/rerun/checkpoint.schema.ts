import { z } from 'zod';
import { workerCheckpointSchema, workerSavedCheckpointBaseSchema } from '../checkpoint.schema.ts';
import { workerGradeCheckpointSchema } from '../grading/checkpoint.schema.ts';
import { rerunWorkRequestSchema } from '../execution.schema.ts';

export const workerRerunCheckpointSchema = workerSavedCheckpointBaseSchema.safeExtend({
  kind: z.literal('rerun'),
  baseline: rerunWorkRequestSchema.shape.baseline,
  task_checkpoint: workerCheckpointSchema,
  status: z.enum(['completed', 'failed', 'cancelled', 'unknown']),
});

export const workerSavedCheckpointSchema = z.union([
  workerCheckpointSchema,
  workerGradeCheckpointSchema,
  workerRerunCheckpointSchema,
]);
