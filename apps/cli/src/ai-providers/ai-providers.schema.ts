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

/** What `malm ai-providers list` and `malm server status` report about AI providers. */
export const aiProviderListSchema = z.strictObject({
  providers: z.array(
    z.strictObject({
      provider: z.string(),
      state: z.enum(['configured', 'not_configured']),
      models: z.array(z.string()),
    }),
  ),
  // Reviews of API key runs use these models; runs on the Claude plan are reviewed on the plan.
  review_models: z.array(z.string()),
});

export type AiProviderList = z.infer<typeof aiProviderListSchema>;
