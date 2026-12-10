import { z } from 'zod';
import { modelCallSchema, modelProviderSchema, usageSummarySchema } from '@malm/eval-contracts';
export const callRowsSchema = z.array(
  modelCallSchema.extend({ started_at: z.coerce.date(), finished_at: z.coerce.date().nullable() }),
);
export const summaryRowsSchema = z.array(
  usageSummarySchema
    .omit({ coverage: true })
    .extend({ provider: modelProviderSchema.nullable(), model: z.string().nullable() }),
);
export const usageObjectSchema = z.record(z.string(), z.unknown());
const tokens = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const usageReportSchema = z.object({
  input_tokens: tokens.optional(),
  output_tokens: tokens.optional(),
  prompt_tokens: tokens.optional(),
  completion_tokens: tokens.optional(),
  cache_read_input_tokens: tokens.optional(),
  cache_creation_input_tokens: tokens.optional(),
  prompt_cache_hit_tokens: tokens.optional(),
  input_tokens_details: z.object({ cached_tokens: tokens.optional() }).optional(),
  prompt_tokens_details: z.object({ cached_tokens: tokens.optional() }).optional(),
  cache_creation: z
    .object({
      ephemeral_5m_input_tokens: tokens.optional(),
      ephemeral_1h_input_tokens: tokens.optional(),
    })
    .optional(),
  // Anthropic counts hosted tool calls here, e.g. `web_search_requests`.
  server_tool_use: z.record(z.string(), z.unknown()).optional(),
});
