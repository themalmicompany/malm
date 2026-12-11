import { z } from 'zod';

export const trialSelectionSchema = z
  .object({
    trial_id: z.string(),
    scenario_id: z.string(),
    coding_agent_index: z.number().int().nonnegative(),
    repetition: z.number().int().positive(),
    attempt: z.number().int().positive(),
  })
  .strict();
