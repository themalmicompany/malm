import { sql } from 'drizzle-orm';
import type { Transaction } from '../../database/connection.ts';
import type { z } from 'zod';
import {
  pricePageSchema,
  usagePageSchema,
  modelPriceSchema,
  modelCallSchema,
} from '@malm/eval-contracts';
import type { priceQuerySchema, usageQuerySchema } from '@malm/eval-contracts';
import { priceSourceUrl, publicPriceRates, publicContextRates } from './prices.ts';
import { priceRowsSchema, priceSyncRowsSchema } from './prices.schema.ts';
import { callRowsSchema, summaryRowsSchema } from './usage.schema.ts';

export const listModelPrices = async (db: Transaction, query: z.infer<typeof priceQuerySchema>) => {
  const page = await db.execute(sql`WITH latest AS (
    SELECT DISTINCT ON (provider,model) * FROM malm.model_prices
    ${query.version_id ? sql`WHERE id=${query.version_id}` : sql``}
    ORDER BY provider,model,observed_at DESC,id DESC)
    SELECT id,provider,model,rates,time_dependent,observed_at,source_revision
    FROM latest WHERE true
    ${query.provider ? sql`AND provider=${query.provider}` : sql``}
    ${query.model ? sql`AND model=${query.model}` : sql``}
    ${query.cursor ? sql`AND id>${query.cursor}` : sql``}
    ORDER BY id LIMIT ${query.limit + 1}`);
  const state = await db.execute(
    sql`SELECT checked_at,succeeded_at,status FROM malm.model_price_syncs WHERE source='litellm'`,
  );
  const sync = priceSyncRowsSchema.parse(state.rows)[0];
  const items = priceRowsSchema
    .parse(page.rows)
    .slice(0, query.limit)
    .map((row) =>
      modelPriceSchema.parse({
        ...row,
        rates: publicPriceRates(row.rates),
        context_rates: publicContextRates(row.rates),
        observed_at: row.observed_at.toISOString(),
        currency: 'USD',
        unit: 'token',
        source_url: priceSourceUrl(row.source_revision),
      }),
    );
  return pricePageSchema.parse({
    schema_version: 1,
    items,
    next_cursor: page.rows.length > query.limit ? items.at(-1)?.id : null,
    last_checked_at: sync?.checked_at.toISOString() ?? null,
    last_success_at: sync?.succeeded_at?.toISOString() ?? null,
    sync_status: sync?.status ?? 'never',
  });
};

/** Totals cover the whole filter; cursor pagination only limits the individual call list. */
export const readModelUsage = async (
  db: Transaction,
  org: string,
  query: z.infer<typeof usageQuerySchema>,
) => {
  const filter = sql`org_id=${org} AND started_at>=${query.from}::timestamptz AND started_at<${query.to}::timestamptz
    ${query.execution_id ? sql`AND execution_id=${query.execution_id}` : sql``}`;
  const result = await db.execute(sql`WITH filtered AS MATERIALIZED (
    SELECT id,execution_id,purpose,provider,model,started_at,finished_at,status,usage,cost_usd,price_id
    FROM malm.model_calls WHERE ${filter}
  ), totals AS (SELECT provider,model,count(*)::int AS calls,
    jsonb_build_object(
      'input',COALESCE(sum((usage->>'input')::bigint),0),
      'output',COALESCE(sum((usage->>'output')::bigint),0),
      'cache_read',COALESCE(sum((usage->>'cache_read')::bigint),0),
      'cache_write',COALESCE(sum((usage->>'cache_write')::bigint),0),
      'cache_write_1h',COALESCE(sum((usage->>'cache_write_1h')::bigint),0)
    ) AS recorded_tokens,
    count(*) FILTER (WHERE status<>'complete')::int AS incomplete_calls,
    count(*) FILTER (WHERE cost_usd IS NULL)::int AS unpriced_calls,
    sum(cost_usd)::text AS cost_usd
    FROM filtered GROUP BY GROUPING SETS ((),(provider,model)) ORDER BY provider,model
  ), page AS (SELECT id,execution_id,purpose,provider,model,started_at,finished_at,status,usage,cost_usd::text,price_id
    FROM filtered WHERE true ${query.cursor ? sql`AND id>${query.cursor}` : sql``}
    ORDER BY id LIMIT ${query.limit + 1})
    SELECT (SELECT jsonb_agg(to_jsonb(totals) ORDER BY provider,model) FROM totals) AS summaries,
      (SELECT COALESCE(jsonb_agg(to_jsonb(page) ORDER BY id),'[]'::jsonb) FROM page) AS items`);
  const summaries = summaryRowsSchema.parse(result.rows[0]?.['summaries']);
  const calls = callRowsSchema.parse(result.rows[0]?.['items']);
  const total = summaries.find((row) => row.provider === null);
  const coverage = (row: Record<string, unknown> | undefined) =>
    row?.['calls'] === 0 ? 'empty' : row?.['unpriced_calls'] === 0 ? 'complete' : 'partial';
  const items = calls.slice(0, query.limit).map((row) =>
    modelCallSchema.parse({
      ...row,
      started_at: row.started_at.toISOString(),
      finished_at: row.finished_at?.toISOString() ?? null,
    }),
  );
  return usagePageSchema.parse({
    schema_version: 1,
    period: { from: query.from, to: query.to },
    summary: {
      ...total,
      coverage: coverage(total),
    },
    by_model: summaries
      .filter((row) => row['provider'] !== null)
      .map((row) => ({ ...row, coverage: coverage(row) })),
    items,
    next_cursor: calls.length > query.limit ? items.at(-1)?.id : null,
  });
};
