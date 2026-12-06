import { z } from 'zod';
import { workerCheckpointSchema, controllerTrialCheckpointSchema } from '../checkpoint.schema.ts';
import { workerGradeCheckpointSchema } from '../grading/checkpoint.schema.ts';
import { workerRerunCheckpointSchema } from '../rerun/checkpoint.schema.ts';
import { controllerExecutionCheckpointSchema } from '../controller/results.schema.ts';
import {
  workerControllerCheckpointSchema,
  workerPreparationCheckpointSchema,
} from '../controller.schema.ts';
import { workerTaskAdmissionCheckpointSchema } from '../task-admission/checkpoint.schema.ts';

export const workerControlCheckpointSchema = z.union([
  workerControllerCheckpointSchema,
  workerPreparationCheckpointSchema,
  workerTaskAdmissionCheckpointSchema,
]);
export const workerCaptureManifestSchema = z.union([
  workerCheckpointSchema,
  workerGradeCheckpointSchema,
  workerRerunCheckpointSchema,
  workerControllerCheckpointSchema,
  workerPreparationCheckpointSchema,
  workerTaskAdmissionCheckpointSchema,
]);

// Read-only downloads accept both runtimes; worker upload authority stays unchanged.
export const resultCaptureManifestSchema = z.union([
  workerCaptureManifestSchema,
  controllerTrialCheckpointSchema,
  controllerExecutionCheckpointSchema,
]);

export const isControlCheckpoint = (
  manifest: z.infer<typeof resultCaptureManifestSchema>,
): manifest is z.infer<typeof workerControlCheckpointSchema> =>
  'kind' in manifest && ['controller', 'preparation', 'task_admission'].includes(manifest.kind);
