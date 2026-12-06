import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  numeric,
  pgPolicy,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { modelProviderSchema, tokenUsageSchema } from '@malm/eval-contracts';

import { api, malm, gateway } from './roles.ts';
import { organizations } from './organizations.ts';
import { executions } from './executions.ts';
import { modelPrices } from './model-prices.ts';
import { enumValues, typedJson } from './typed-json.ts';
import {
  modelCallPurposeSchema,
  modelCallStatusSchema,
  type ModelCallPurpose,
  type ModelCallStatus,
} from './schemas.schema.ts';

/**
 * One metered model call. The gateway writes it; the API reads it for usage.
 * Token counts are integers and only money uses the numeric type.
 */
export const modelCalls = malm
  .table(
    'model_calls',
    {
      id: uuid('id')
        .default(sql`uuidv7()`)
        .primaryKey(),
      org_id: uuid('org_id').notNull(),
      execution_id: uuid('execution_id').notNull(),
      purpose: text('purpose').$type<ModelCallPurpose>().notNull(),
      provider: text('provider').notNull(),
      model: text('model').notNull(),
      usage: typedJson(tokenUsageSchema, 'model_calls.usage'),
      cost_usd: numeric('cost_usd', { precision: 36, scale: 18 }),
      price_id: uuid('price_id').references(() => modelPrices.id, { onDelete: 'restrict' }),
      status: text('status').$type<ModelCallStatus>().default('pending').notNull(),
      started_at: timestamp('started_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      finished_at: timestamp('finished_at', { withTimezone: true, precision: 3 }),
    },
    (table) => [
      index('model_calls_org_period').on(table.org_id, table.started_at, table.id),
      index('model_calls_org_execution_period').on(
        table.org_id,
        table.execution_id,
        table.started_at,
        table.id,
      ),
      check(
        'model_calls_provider_check',
        sql.raw(`provider IN (${enumValues(modelProviderSchema)})`),
      ),
      check(
        'model_calls_purpose_check',
        sql.raw(`purpose IN (${enumValues(modelCallPurposeSchema)})`),
      ),
      check(
        'model_calls_status_check',
        sql.raw(`status IN (${enumValues(modelCallStatusSchema)})`),
      ),
      check('model_calls_cost_check', sql`${table.cost_usd} IS NULL OR ${table.cost_usd} >= 0`),
      check(
        'model_calls_usage_check',
        sql`(${table.status} = 'complete') = (${table.usage} IS NOT NULL)`,
      ),
      foreignKey({
        name: 'model_calls_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'model_calls_org_id_execution_id_fkey',
        columns: [table.org_id, table.execution_id],
        foreignColumns: [executions.org_id, executions.id],
      }).onDelete('cascade'),
      // The API may read its tenant's usage; it never writes metering rows.
      pgPolicy('model_calls_tenant', {
        as: 'permissive',
        for: 'select',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('model_calls_gateway', {
        as: 'permissive',
        for: 'select',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('model_calls_gateway_insert', {
        as: 'permissive',
        for: 'insert',
        to: gateway,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('model_calls_gateway_update', {
        as: 'permissive',
        for: 'update',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
    ],
  )
  .enableRLS();
