import { z } from 'zod';
import {
  controllerSavedTrialHeadSchema,
  checkpointReferenceSchema,
  hostedEvalConfigSchema,
  preparedEvalCandidateSchema,
  inputReferenceSchema,
} from '@malm/eval-contracts';

export const controllerSavedResultRowSchema = z.object({
  config: hostedEvalConfigSchema,
  candidate: preparedEvalCandidateSchema,
  input_manifest: inputReferenceSchema,
  native_checkpoint: checkpointReferenceSchema,
  checkpoint: checkpointReferenceSchema,
  outcome: controllerSavedTrialHeadSchema,
  grade_id: z.uuid(),
});

export const controllerSavedRequestRowSchema = z.object({ request_id: z.uuid() });
