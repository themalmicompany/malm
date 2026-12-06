import { z } from 'zod';

export const stepSchema = z.object({
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  duration_seconds: z.number().nullable(),
  usage: z.object({
    input_tokens: z.number().nullable(),
    output_tokens: z.number().nullable(),
    cache_tokens: z.number().nullable(),
    cost_usd: z.number().nullable(),
  }),
  failure: z.object({ exception_type: z.string(), exception_message: z.string() }).nullable(),
});
export type Step = z.infer<typeof stepSchema>;
