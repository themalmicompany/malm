import { v7 as uuid } from 'uuid';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Database } from '../../database/connection.ts';
import type { z } from 'zod';
import { modelCalls } from '../database/tables/model-calls.ts';
import { modelPrices } from '../database/tables/model-prices.ts';
import type { modelGrantSchema } from './gateway.schema.ts';
import type { tokenUsageSchema } from '@malm/eval-contracts';
import { timePriceSchema } from './prices.schema.ts';

/** Base rates are a ceiling only when imported off-peak rates are demonstrably lower. */
export const supportsPeakEstimate = (entry: unknown, rates: Record<string, string>) => {
  const parsed = timePriceSchema.safeParse(entry);
  if (!parsed.success) {
    return false;
  }
  let found = false;
  for (const [name, value] of Object.entries(parsed.data.off_peak_pricing)) {
    if (!name.includes('cost')) {
      continue;
    }
    found = true;
    const base = rates[name];
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < 0 ||
      base === undefined ||
      value > Number(base)
    ) {
      return false;
    }
  }
  return found;
};

/** Choose supported standard token rates; unknown active pricing dimensions stay unpriced. */
export const costRates = (
  rates: Record<string, string>,
  usage: z.infer<typeof tokenUsageSchema>,
) => {
  if (
    Object.keys(rates).some(
      (key) => key.includes('_above_') && !/_above_(?:\d+k_tokens|1hr|12hr)$/u.test(key),
    )
  ) {
    return [{ count: 1, rate: null }];
  }
  const prompt = usage.input + usage.cache_read + usage.cache_write + usage.cache_write_1h;
  const selected = { ...rates };
  const overrides: { key: string; threshold: number; value: string }[] = [];
  for (const [key, value] of Object.entries(rates)) {
    const match = /^(.*)_above_(\d+)k_tokens$/u.exec(key);
    if (match?.[1] && match[2]) {
      overrides.push({ key: match[1], threshold: Number(match[2]) * 1000, value });
    }
  }
  for (const rule of overrides.sort((a, b) => a.threshold - b.threshold)) {
    if (prompt > rule.threshold) {
      selected[rule.key] = rule.value;
    }
  }
  const fields: { category: keyof typeof usage; field: string }[] = [
    { category: 'input', field: 'input_cost_per_token' },
    { category: 'output', field: 'output_cost_per_token' },
    { category: 'cache_read', field: 'cache_read_input_token_cost' },
    { category: 'cache_write', field: 'cache_creation_input_token_cost' },
    { category: 'cache_write_1h', field: 'cache_creation_input_token_cost_above_1hr' },
  ];
  return fields.map(({ category, field }) => {
    const count = usage[category];
    return { count, rate: count === 0 ? '0' : (selected[field] ?? null) };
  });
};

/** The fields every model call row needs, without any budget reservation. */
type ModelCallOwner = Pick<
  z.infer<typeof modelGrantSchema>,
  | 'org_id'
  | 'execution_id'
  | 'trial_id'
  | 'attempt'
  | 'request_id'
  | 'purpose'
  | 'provider'
  | 'model'
>;

/** A pending row survives crashes; no model request is replayed to repair accounting. */
export const beginModelCall = async (db: Database, claims: ModelCallOwner) => {
  // Forced tenant policies on model_calls need the call's organization on the
  // metering transaction; the gateway pool is shared across tenants.
  const price = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('malm.org_id', ${claims.org_id}, true)`);
    const [entry] = await tx
      .select()
      .from(modelPrices)
      .where(and(eq(modelPrices.provider, claims.provider), eq(modelPrices.model, claims.model)))
      .orderBy(desc(modelPrices.observed_at), desc(modelPrices.id))
      .limit(1);
    return entry;
  });
  const id = uuid();
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('malm.org_id', ${claims.org_id}, true)`);
    await tx.insert(modelCalls).values({
      id,
      org_id: claims.org_id,
      execution_id: claims.execution_id,
      purpose:
        claims.purpose === 'analysis'
          ? 'analysis'
          : claims.purpose === 'judge'
            ? 'review'
            : 'trial',
      provider: claims.provider,
      model: claims.model,
      price_id: price?.id ?? null,
    });
  });
  return async (result: {
    usage: z.infer<typeof tokenUsageSchema> | null;
    model: string | null;
    tier: string | null;
  }) => {
    const terms =
      result.usage &&
      price &&
      (!result.tier || ['default', 'standard'].includes(result.tier)) &&
      (!price.time_dependent || supportsPeakEstimate(price.source_entry, price.rates))
        ? costRates(price.rates, result.usage)
        : null;
    const priced = terms?.every((term) => term.rate !== null);
    const cost =
      priced && terms
        ? sql`(${sql.join(
            terms.map(({ count, rate }) => sql`${String(count)}::numeric * ${rate}::numeric`),
            sql` + `,
          )})`
        : null;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('malm.org_id', ${claims.org_id}, true)`);
      await tx
        .update(modelCalls)
        .set({
          status: result.usage ? 'complete' : 'incomplete',
          usage: result.usage,
          finished_at: new Date(),
          cost_usd: cost,
        })
        .where(and(eq(modelCalls.id, id), eq(modelCalls.status, 'pending')));
    });
  };
};
