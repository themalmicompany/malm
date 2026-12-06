import { resourceIdSchema } from '@malm/contracts';
import { inputReferenceSchema, workRequestSchema } from '@malm/eval-contracts';
import { controllerWorkRowSchema } from '../work.schema.ts';

export const controllerCaptureWorkSchema = controllerWorkRowSchema.extend({
  evaluation_id: resourceIdSchema,
  input_manifest: inputReferenceSchema,
  work_request: workRequestSchema,
});
