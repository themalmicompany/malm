import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  integer,
  pgPolicy,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { connectionAuthSchema, connectionUseSchema } from '@malm/contracts';
import type { z } from 'zod';

import { api, malm, executionController } from './roles.ts';
import { organizations } from './organizations.ts';
import { enumValues, typedJson } from './typed-json.ts';
import {
  connectionCheckStatusSchema,
  connectionDestinationsSchema,
  connectionKindSchema,
  connectionStatusSchema,
  type ConnectionCheckStatus,
  type ConnectionKind,
  type ConnectionStatus,
} from './schemas.schema.ts';

/**
 * One customer connection. A value-only connection uses the `value` auth field.
 */
export const connections = malm
  .table(
    'connections',
    {
      id: uuid('id')
        .default(sql`uuidv7()`)
        .primaryKey(),
      org_id: uuid('org_id').notNull(),
      name: text('name').notNull(),
      use: text('use').$type<z.infer<typeof connectionUseSchema>>().notNull(),
      revision: integer('revision').default(1).notNull(),
      kind: text('kind').$type<ConnectionKind>().notNull(),
      auth: typedJson(connectionAuthSchema, 'connections.auth').notNull(),
      destinations: typedJson(connectionDestinationsSchema, 'connections.destinations').notNull(),
      encrypted_token: text('encrypted_token').notNull(),
      key_id: text('key_id').notNull(),
      status: text('status').$type<ConnectionStatus>().default('active').notNull(),
      check_status: text('check_status')
        .$type<ConnectionCheckStatus>()
        .default('not-checked')
        .notNull(),
      checked_at: timestamp('checked_at', { withTimezone: true, precision: 3 }),
      created_at: timestamp('created_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      updated_at: timestamp('updated_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
    },
    (table) => [
      unique('connections_org_id_name_key').on(table.org_id, table.name),
      check('connections_revision_check', sql`${table.revision} > 0`),
      check('connections_kind_auth_check', sql`${table.kind} = ${table.auth}->>'type'`),
      check('connections_use_check', sql.raw(`"use" IN (${enumValues(connectionUseSchema)})`)),
      check('connections_kind_check', sql.raw(`kind IN (${enumValues(connectionKindSchema)})`)),
      check(
        'connections_status_check',
        sql.raw(`status IN (${enumValues(connectionStatusSchema)})`),
      ),
      check(
        'connections_check_status_check',
        sql.raw(`check_status IN (${enumValues(connectionCheckStatusSchema)})`),
      ),
      foreignKey({
        name: 'connections_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      pgPolicy('connections_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      // The controller reads the static and OAuth credentials of its own tenant.
      pgPolicy('connections_controller', {
        as: 'permissive',
        for: 'select',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid AND kind IN ('static', 'oauth2') AND status = 'active'`,
      }),
      // It may only store a refreshed OAuth token (column grant in migration 0007).
      pgPolicy('connections_controller_refresh', {
        as: 'permissive',
        for: 'update',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid AND kind = 'oauth2' AND status = 'active'`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid AND kind = 'oauth2' AND status = 'active'`,
      }),
    ],
  )
  .enableRLS();
