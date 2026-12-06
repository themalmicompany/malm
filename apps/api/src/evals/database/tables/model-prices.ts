import { sql } from 'drizzle-orm';
import { boolean, check, index, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { modelProviderSchema } from '@malm/eval-contracts';

import { malm } from './roles.ts';
import { enumValues, typedJson } from './typed-json.ts';
import {
  modelPriceSourceEntrySchema,
  modelPriceSyncStatusSchema,
  modelRatesSchema,
  type ModelPriceSyncStatus,
} from './schemas.schema.ts';

/** One observed price for one provider model. */
export const modelPrices = malm.table(
  'model_prices',
  {
    id: uuid('id')
      .default(sql`uuidv7()`)
      .primaryKey(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    rates: typedJson(modelRatesSchema, 'model_prices.rates').notNull(),
    time_dependent: boolean('time_dependent').notNull(),
    source_entry: typedJson(modelPriceSourceEntrySchema, 'model_prices.source_entry').notNull(),
    fingerprint: text('fingerprint').notNull(),
    source_revision: text('source_revision').notNull(),
    observed_at: timestamp('observed_at', { withTimezone: true, precision: 3 })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('model_prices_lookup').on(table.provider, table.model, table.observed_at, table.id),
    check(
      'model_prices_provider_check',
      sql.raw(`provider IN (${enumValues(modelProviderSchema)})`),
    ),
    check('model_prices_fingerprint_check', sql`${table.fingerprint} ~ '^[a-f0-9]{64}$'`),
  ],
);

/** The last price-sync attempt, one row per source. */
export const modelPriceSyncs = malm.table(
  'model_price_syncs',
  {
    source: text('source').primaryKey(),
    checked_at: timestamp('checked_at', { withTimezone: true, precision: 3 }).notNull(),
    succeeded_at: timestamp('succeeded_at', { withTimezone: true, precision: 3 }),
    status: text('status').$type<ModelPriceSyncStatus>().notNull(),
  },
  () => [
    check(
      'model_price_syncs_status_check',
      sql.raw(`status IN (${enumValues(modelPriceSyncStatusSchema)})`),
    ),
  ],
);
