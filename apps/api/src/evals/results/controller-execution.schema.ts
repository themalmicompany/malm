import { z } from 'zod';
import {
  controllerExecutionActionSchema,
  controllerExecutionResultHeadSchema,
  controllerResultHeadSchema,
  hostedEvalConfigSchema,
  inputReferenceSchema,
  preparedEvalCandidateSchema,
  checkpointReferenceSchema,
  trialSelectionManifestSchema,
  workRequestSchema,
} from '@malm/eval-contracts';

export const controllerExecutionSnapshotSchema = z
  .object({
    controller_action: controllerExecutionActionSchema.nullable(),
    result_head: z
      .union([controllerExecutionResultHeadSchema, controllerResultHeadSchema])
      .nullable(),
    checkpoint: checkpointReferenceSchema.nullable(),
    work_request: workRequestSchema,
  })
  .strip();

export const controllerExecutionResultRowSchema = controllerExecutionSnapshotSchema.extend({
  config_snapshot: hostedEvalConfigSchema,
  input_manifest: inputReferenceSchema,
  selection_manifest: trialSelectionManifestSchema.nullable(),
  preparation: preparedEvalCandidateSchema.nullable(),
  prepared_image_present: z.boolean(),
});
