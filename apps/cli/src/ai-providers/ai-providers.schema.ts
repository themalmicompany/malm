import { z } from 'zod';

/** The `helm get values` fields an AI provider change reads; the rest is reused as is. */
export const releaseValuesSchema = z.looseObject({
  api: z
    .looseObject({
      executionModels: z.array(z.string()).optional(),
      reviewModels: z.array(z.string()).optional(),
    })
    .optional(),
  controller: z.looseObject({ enabled: z.boolean().optional() }).optional(),
  modelGateway: z
    .looseObject({ podAnnotations: z.record(z.string(), z.string()).optional() })
    .optional(),
});
