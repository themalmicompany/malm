import { z } from 'zod';
import { modelProviderSchema } from './model/route.schema.ts';

export const moneySchema = z.string().regex(/^\d+(?:\.\d+)?$/u);
const rate = z.string().regex(/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu);
export const modelRatesSchema = z.object({
  input: rate,
  output: rate,
  cache_read: rate.nullable(),
  cache_write: rate.nullable(),
  cache_write_1h: rate.nullable(),
});
export const modelPriceSchema = z.object({
  id: z.uuid(),
  provider: modelProviderSchema,
  model: z.string(),
  currency: z.literal('USD'),
  unit: z.literal('token'),
  rates: modelRatesSchema,
  context_rates: z.array(z.object({ above_tokens: z.number().int(), rates: modelRatesSchema })),
  time_dependent: z.boolean(),
  observed_at: z.iso.datetime(),
  source_revision: z.string(),
  source_url: z.url(),
});
export const priceQuerySchema = z.object({
  version_id: z.uuid().optional(),
  provider: modelProviderSchema.optional(),
  model: z.string().min(1).max(200).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export const pricePageSchema = z.object({
  schema_version: z.literal(1),
  items: z.array(modelPriceSchema),
  next_cursor: z.uuid().nullable(),
  last_checked_at: z.iso.datetime().nullable(),
  last_success_at: z.iso.datetime().nullable(),
  sync_status: z.enum(['never', 'ok', 'failed']),
});
export const tokenUsageSchema = z.object({
  input: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  output: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  cache_read: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  cache_write: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  cache_write_1h: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  // Provider-hosted tool calls (web search, fetch); they have no token price, so the call stays unpriced.
  hosted_tool_requests: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});
export const usageQuerySchema = z
  .object({
    from: z.iso.datetime(),
    to: z.iso.datetime(),
    execution_id: z.uuid().optional(),
    cursor: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .refine(({ from, to }) => {
    const duration = Date.parse(to) - Date.parse(from);
    return duration > 0 && duration <= 31 * 86400000;
  }, 'Choose a positive UTC interval of at most 31 days.');
export const modelCallSchema = z.object({
  id: z.uuid(),
  execution_id: z.uuid(),
  purpose: z.enum(['trial', 'review', 'analysis']),
  provider: modelProviderSchema,
  model: z.string(),
  status: z.enum(['pending', 'complete', 'incomplete']),
  usage: tokenUsageSchema.nullable(),
  cost_usd: moneySchema.nullable(),
  price_id: z.uuid().nullable(),
  started_at: z.iso.datetime(),
  finished_at: z.iso.datetime().nullable(),
});
export const usageSummarySchema = z.object({
  recorded_tokens: tokenUsageSchema,
  calls: z.number().int(),
  incomplete_calls: z.number().int(),
  unpriced_calls: z.number().int(),
  cost_usd: moneySchema.nullable(),
  coverage: z.enum(['complete', 'partial', 'empty']),
});
export const usagePageSchema = z.object({
  schema_version: z.literal(1),
  period: z.object({ from: z.iso.datetime(), to: z.iso.datetime() }),
  summary: usageSummarySchema,
  by_model: z.array(
    usageSummarySchema.extend({ provider: modelProviderSchema, model: z.string() }),
  ),
  items: z.array(modelCallSchema),
  next_cursor: z.uuid().nullable(),
});
