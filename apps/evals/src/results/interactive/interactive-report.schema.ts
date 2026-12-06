import { z } from 'zod';
import {
  controllerSavedTrialCheckpointSchema,
  controllerTrialCheckpointSchema,
} from '@malm/eval-contracts';

export const retainedCheckpointSchema = z.union([
  controllerSavedTrialCheckpointSchema,
  controllerTrialCheckpointSchema,
]);
export const metricsSchema = z.object({
  final_metrics: z.object({
    total_prompt_tokens: z.number().int().nonnegative(),
    total_completion_tokens: z.number().int().nonnegative(),
    total_cached_tokens: z.number().int().nonnegative().nullish(),
    total_cost_usd: z.number().nonnegative().nullish(),
  }),
});
