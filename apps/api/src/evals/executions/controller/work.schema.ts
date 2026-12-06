import { z } from 'zod';
import {
  mtestEvalConfigSchema,
  preparedEvalCandidateSchema,
  trialSelectionSchema,
  executionResourcesSchema,
  trialSelectionManifestSchema,
  inputReferenceSchema,
  controllerPreparedImageSchema,
  workRequestSchema,
} from '@malm/eval-contracts';

export const controllerWorkRowSchema = z.object({
  evaluation_id: z.uuid(),
  input_manifest: inputReferenceSchema,
  prepared_image: controllerPreparedImageSchema.nullable(),
  config: mtestEvalConfigSchema,
  candidate: preparedEvalCandidateSchema,
  selection: z.array(trialSelectionSchema),
  selection_manifest: trialSelectionManifestSchema.nullable(),
  plan_auth: z.boolean().nullable(),
  resources: executionResourcesSchema,
  work_request: workRequestSchema,
});
