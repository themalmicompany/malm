import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import { hostedEvalConfigSchema, trialSelectionSchema } from '@malm/eval-contracts';

export const workerExecutionRowSchema = z.object({
  id: resourceIdSchema,
  org_id: resourceIdSchema,
  evaluation_id: resourceIdSchema,
  config_snapshot: hostedEvalConfigSchema,
  selected_trials: z.array(trialSelectionSchema),
});
