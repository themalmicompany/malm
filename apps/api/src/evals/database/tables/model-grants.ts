import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgPolicy, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { controllerModelScopeSchema } from '../../model-gateway/gateway.schema.ts';

import { malm, executionController } from './roles.ts';
import { organizations } from './organizations.ts';
import { executions } from './executions.ts';
import { typedJson } from './typed-json.ts';

/** One short-lived model grant the controller holds for an execution. */
export const modelGrants = malm
  .table(
    'model_grants',
    {
      nonce_sha256: text('nonce_sha256').primaryKey(),
      org_id: uuid('org_id').notNull(),
      execution_id: uuid('execution_id').notNull(),
      scope: typedJson(controllerModelScopeSchema, 'model_grants.scope').notNull(),
      created_at: timestamp('created_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      expires_at: timestamp('expires_at', { withTimezone: true, precision: 3 }).notNull(),
    },
    (table) => [
      index('model_grants_execution').on(table.org_id, table.execution_id),
      check('model_grants_nonce_sha256_check', sql`${table.nonce_sha256} ~ '^[a-f0-9]{64}$'`),
      foreignKey({
        name: 'model_grants_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'model_grants_org_id_execution_id_fkey',
        columns: [table.org_id, table.execution_id],
        foreignColumns: [executions.org_id, executions.id],
      }).onDelete('cascade'),
      pgPolicy('model_grants_controller', {
        as: 'permissive',
        for: 'all',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
      }),
    ],
  )
  .enableRLS();
