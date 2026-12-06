import { createHash } from 'node:crypto';
import { v7 as uuid } from 'uuid';
import {
  catalogSchema,
  priceSnapshotSchema,
  revisionSchema,
  type PriceSyncMode,
} from './prices.schema.ts';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../database/connection.ts';
import { createHttpClient, readHttpBody } from '@malm/http-client';
import { modelPrices, modelPriceSyncs } from '../database/tables/model-prices.ts';
import { modelPriceSourceEntrySchema } from '../database/tables/schemas.schema.ts';
import { modelProviderSchema } from '@malm/eval-contracts';
import { bundledPriceSnapshotJson } from './prices.snapshot.ts';

const repository = 'https://raw.githubusercontent.com/BerriAI/litellm';

type PriceItem = Pick<
  typeof modelPrices.$inferInsert,
  'provider' | 'model' | 'rates' | 'time_dependent' | 'source_entry' | 'fingerprint'
>;

type PriceCatalog = { revision: string; items: PriceItem[] };

let parsedSnapshot: PriceCatalog | undefined;

/**
 * Pinned LiteLLM catalog (MIT, https://github.com/BerriAI/litellm) for installs
 * that cannot reach GitHub. Parsed on first use; regenerate with
 * `apps/api/src/evals/model-gateway/generate-price-snapshot.ts`.
 */
export const bundledPriceSnapshot = () => {
  parsedSnapshot ??= (() => {
    const parsed = priceSnapshotSchema.parse(JSON.parse(bundledPriceSnapshotJson));
    return {
      revision: parsed.revision,
      items: parsed.items.map((item) => ({
        ...item,
        source_entry: modelPriceSourceEntrySchema.parse(item.source_entry),
      })),
    };
  })();
  return parsedSnapshot;
};

export type { PriceSyncMode };

export const priceSourceUrl = (revision: string) =>
  `${repository}/${revision}/model_prices_and_context_window.json`;

export const publicPriceRates = (rates: Record<string, string>) => ({
  input: rates['input_cost_per_token'],
  output: rates['output_cost_per_token'],
  cache_read: rates['cache_read_input_token_cost'] ?? null,
  cache_write: rates['cache_creation_input_token_cost'] ?? null,
  cache_write_1h: rates['cache_creation_input_token_cost_above_1hr'] ?? null,
});

export const publicContextRates = (rates: Record<string, string>) => {
  const thresholds = [
    ...new Set(
      Object.keys(rates).flatMap((key) => {
        const match = /_above_(\d+)k_tokens$/u.exec(key);
        return match?.[1] ? [Number(match[1])] : [];
      }),
    ),
  ].sort((a, b) => a - b);
  const selected = { ...rates };
  return thresholds.map((threshold) => {
    const suffix = `_above_${String(threshold)}k_tokens`;
    for (const [key, value] of Object.entries(rates)) {
      if (key.endsWith(suffix)) {
        selected[key.slice(0, -suffix.length)] = value;
      }
    }
    return { above_tokens: threshold * 1000, rates: publicPriceRates(selected) };
  });
};

/** Only direct chat providers are imported; catalog discovery never enables execution. */
export const normalizePrices = (value: unknown) => {
  const catalog = catalogSchema.parse(value);
  const items: PriceItem[] = [];
  const seen = new Map<string, string>();
  for (const [key, entry] of Object.entries(catalog)) {
    const provider = modelProviderSchema.safeParse(entry.litellm_provider);
    if (!provider.success || entry.mode !== 'chat') {
      continue;
    }
    const model = key.startsWith(`${provider.data}/`) ? key.slice(provider.data.length + 1) : key;
    if (/[^\x21-\x7e]/u.test(model)) {
      throw new Error('Invalid model identifier.');
    }
    // Prefer the direct wire ID over LiteLLM's provider-prefixed alias when both exist.
    if (key !== model && catalog[model]?.litellm_provider === provider.data) {
      continue;
    }
    if (model.length > 200 || model.includes('/')) {
      continue;
    }
    const rates: Record<string, string> = {};
    for (const [name, rate] of Object.entries(entry)) {
      if (name.includes('cost') && typeof rate === 'number') {
        if (!Number.isFinite(rate) || rate < 0) {
          throw new Error('Invalid model price.');
        }
        rates[name] = String(rate);
      }
    }
    if (!rates['input_cost_per_token'] || !rates['output_cost_per_token']) {
      continue;
    }
    const identity = `${provider.data}/${model}`;
    const timeDependent = entry['off_peak_pricing'] !== undefined;
    const normalized = {
      rates: Object.fromEntries(Object.entries(rates).sort()),
      time_dependent: timeDependent,
    };
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({ ...normalized, off_peak_pricing: entry['off_peak_pricing'] ?? null }),
      )
      .digest('hex');
    if (seen.has(identity)) {
      if (seen.get(identity) !== fingerprint) {
        throw new Error('Ambiguous model price.');
      }
      continue;
    }
    seen.set(identity, fingerprint);
    items.push({
      provider: provider.data,
      model,
      ...normalized,
      source_entry: modelPriceSourceEntrySchema.parse({ ...entry, source_model_key: key }),
      fingerprint,
    });
  }
  if (!['anthropic', 'openai', 'deepseek'].every((p) => items.some((i) => i.provider === p))) {
    throw new Error('Catalog lacks a supported provider.');
  }
  return items;
};

export const fetchPrices = async (revision?: string): Promise<PriceCatalog> => {
  const sha =
    revision === undefined ? await latestRevision() : revisionSchema.parse({ sha: revision }).sha;
  const response = await createHttpClient('https://raw.githubusercontent.com')(
    `/BerriAI/litellm/${sha}/model_prices_and_context_window.json`,
    { timeoutMs: 30000 },
  );
  if (response.status !== 200) {
    response.body.destroy();
    throw new Error('Price source unavailable.');
  }
  const items = normalizePrices(
    JSON.parse((await readHttpBody(response.body, 32 * 1024 * 1024)).toString('utf8')),
  );
  return { revision: sha, items };
};

const latestRevision = async () => {
  const github = createHttpClient('https://api.github.com');
  const revision = await github('/repos/BerriAI/litellm/commits/main', {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'malm-pricing' },
    timeoutMs: 15000,
  });
  if (revision.status !== 200) {
    revision.body.destroy();
    throw new Error('Price revision unavailable.');
  }
  const { sha } = revisionSchema.parse(
    JSON.parse((await readHttpBody(revision.body, 1024 * 1024)).toString('utf8')),
  );
  return sha;
};

const publishPrices = async (
  tx: Transaction,
  snapshot: PriceCatalog,
  { insertMissingOnly = false }: { insertMissingOnly?: boolean } = {},
) => {
  let changed = 0;
  for (const item of snapshot.items) {
    const [previous] = await tx
      .select({ fingerprint: modelPrices.fingerprint })
      .from(modelPrices)
      .where(and(eq(modelPrices.provider, item.provider), eq(modelPrices.model, item.model)))
      .orderBy(desc(modelPrices.observed_at), desc(modelPrices.id))
      .limit(1);
    if (insertMissingOnly ? previous !== undefined : previous?.fingerprint === item.fingerprint) {
      continue;
    }
    await tx
      .insert(modelPrices)
      .values({ id: uuid(), ...item, source_revision: snapshot.revision });
    changed++;
  }
  return changed;
};

const recordSync = async (tx: Transaction, checked: Date) => {
  await tx
    .insert(modelPriceSyncs)
    .values({ source: 'litellm', checked_at: checked, succeeded_at: checked, status: 'ok' })
    .onConflictDoUpdate({
      target: modelPriceSyncs.source,
      set: { checked_at: checked, succeeded_at: checked, status: 'ok' },
    });
};

const recordSyncFailure = async (db: Database, checked: Date) => {
  await db
    .insert(modelPriceSyncs)
    .values({ source: 'litellm', checked_at: checked, status: 'failed' })
    .onConflictDoUpdate({
      target: modelPriceSyncs.source,
      set: { checked_at: checked, status: 'failed' },
      setWhere: sql`${modelPriceSyncs.checked_at} <= ${checked}::timestamptz`,
    });
};

type SyncOutcome =
  | { published: { changed: number; source_revision: string } }
  | { published: { changed: 0; skipped: true } }
  | { published: { changed: 0 } }
  | { unreachable: true };

/**
 * One transaction publishes the whole validated snapshot; failures retain last-good prices.
 * The bundled snapshot bootstraps an empty catalog and, in `bundled` mode, fills in models
 * that have no price yet. Only an online sync records freshness, and only an online sync
 * supersedes an existing price when its fingerprint changes.
 */
export const syncPrices = async (
  db: Database,
  {
    fetch = fetchPrices,
    mode = 'online',
  }: { fetch?: typeof fetchPrices; mode?: PriceSyncMode } = {},
) => {
  const checked = new Date();
  const outcome = await db
    .transaction(async (tx): Promise<SyncOutcome> => {
      const lock = await tx.execute(
        sql`SELECT pg_try_advisory_xact_lock(hashtext('malm-model-prices')) AS acquired`,
      );
      if (lock.rows[0]?.['acquired'] !== true) {
        return { published: { changed: 0, skipped: true } };
      }
      const [existing] = await tx.select({ id: modelPrices.id }).from(modelPrices).limit(1);
      let snapshot: PriceCatalog = bundledPriceSnapshot();
      let unreachable = false;
      if (mode === 'online') {
        try {
          snapshot = await fetch();
        } catch (error) {
          if (existing) {
            throw error;
          }
          unreachable = true;
        }
      }
      const changed = await publishPrices(tx, snapshot, {
        insertMissingOnly: mode === 'bundled' && existing !== undefined,
      });
      if (unreachable) {
        return { unreachable: true };
      }
      if (mode === 'bundled') {
        return changed === 0
          ? { published: { changed } }
          : { published: { changed, source_revision: snapshot.revision } };
      }
      await recordSync(tx, checked);
      return { published: { changed, source_revision: snapshot.revision } };
    })
    .catch(() => null);
  if (outcome !== null && 'published' in outcome) {
    return outcome.published;
  }
  // Off mode never synchronizes, so it records no sync status.
  if (mode === 'online') {
    await recordSyncFailure(db, checked);
  }
  throw new Error('Model price synchronization failed; last valid prices retained.');
};
