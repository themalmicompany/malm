import { z } from 'zod';
// Only the routed and budgeted fields are checked; the provider validates the
// rest, so every field a coding agent sends passes through unchanged.
const outputLimit = z.number().int().positive().optional();
export const chatRequestSchema = z.looseObject({
  model: z.string().min(1),
  stream: z.boolean().default(false),
  max_tokens: outputLimit,
  max_completion_tokens: outputLimit,
});
export const responsesRequestSchema = z.looseObject({
  model: z.string().min(1),
  stream: z.boolean().default(false),
  max_output_tokens: outputLimit,
});
