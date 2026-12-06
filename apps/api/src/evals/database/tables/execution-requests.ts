import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { executionResourcesSchema, workRequestSchema } from '@malm/eval-contracts';

import { api, malm, executionController, gateway } from './roles.ts';
import { organizations } from './organizations.ts';
import { executions } from './executions.ts';
import { enumValues, typedJson } from './typed-json.ts';
import { executionRequestKindSchema, type ExecutionRequestKind } from './schemas.schema.ts';

/**
 * One accepted work request. `id` is the caller's `request_id`, and the
 * `(org_id, id)` primary key is the idempotency boundary for every retry.
 */
export const executionRequests = malm
  .table(
    'execution_requests',
    {
      id: uuid('id').notNull(),
      execution_id: uuid('execution_id').notNull(),
      org_id: uuid('org_id').notNull(),
      kind: text('kind').$type<ExecutionRequestKind>().notNull(),
      request: typedJson(workRequestSchema, 'execution_requests.request').notNull(),
      resources: typedJson(executionResourcesSchema, 'execution_requests.resources').notNull(),
      request_sha256: text('request_sha256').notNull(),
      created_at: timestamp('created_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      superseded_at: timestamp('superseded_at', { withTimezone: true, precision: 3 }),
    },
    (table) => [
      primaryKey({ columns: [table.org_id, table.id], name: 'execution_requests_pkey' }),
      index('execution_requests_execution').on(table.org_id, table.execution_id, table.created_at),
      check(
        'execution_requests_kind_check',
        sql.raw(`kind IN (${enumValues(executionRequestKindSchema)})`),
      ),
      check('execution_requests_sha256_check', sql`${table.request_sha256} ~ '^[a-f0-9]{64}$'`),
      foreignKey({
        name: 'execution_requests_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'execution_requests_org_id_execution_id_fkey',
        columns: [table.org_id, table.execution_id],
        foreignColumns: [executions.org_id, executions.id],
      }).onDelete('cascade'),
      pgPolicy('execution_requests_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('execution_requests_controller', {
        as: 'permissive',
        for: 'all',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
      }),
      // The gateway reads the active request to authorize one live model call.
      pgPolicy('execution_requests_gateway', {
        as: 'permissive',
        for: 'select',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
    ],
  )
  .enableRLS();
