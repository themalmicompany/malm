import { z } from 'zod';
export const modelProviderSchema = z.enum(['anthropic', 'openai', 'deepseek']);
export const modelOperationSchema = z.enum(['messages', 'chat-completions', 'responses']);
export const modelRouteSchema = z
  .object({
    provider: modelProviderSchema,
    operation: modelOperationSchema,
    model: z.string().min(1).max(120),
  })
  .strict();
