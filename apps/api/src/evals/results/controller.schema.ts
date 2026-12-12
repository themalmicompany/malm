import { z } from 'zod';
import {
  controllerScopeSchema,
  controllerResultHeadSchema,
  controllerExecutionResultHeadSchema,
  hostedEvalConfigSchema,
  inputReferenceSchema,
  preparedEvalCandidateSchema,
  sandboxSchema,
  checkpointReferenceSchema,
} from '@malm/eval-contracts';
import { trialCaptureStateSchema } from '../executions/controller/capture/trial-capture.schema.ts';

export const controllerResultRowSchema = controllerScopeSchema.extend({
  evaluation_id: z.uuid(),
  config_snapshot: hostedEvalConfigSchema,
  input_manifest: inputReferenceSchema,
  preparation: preparedEvalCandidateSchema,
  checkpoint: checkpointReferenceSchema.nullable(),
  capture: trialCaptureStateSchema,
  sandbox: sandboxSchema,
  result_head: z
    .union([controllerResultHeadSchema, controllerExecutionResultHeadSchema])
    .nullable(),
  action_revision: z.number().int().positive(),
});
