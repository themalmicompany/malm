import { z } from 'zod';
import { evalConfigSchema, evalAgentSchema } from '@malm/eval-contracts';

export const savedEnvironmentSchema = z.object({
  config: z.object({
    env: evalConfigSchema.shape.env,
    agents: z.array(evalAgentSchema).default([]),
  }),
});
export const isoDateTimeSchema = z.iso.datetime({ offset: true });
