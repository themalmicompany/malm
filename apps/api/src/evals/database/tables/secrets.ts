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
import { secretAuthSchema, secretUseSchema, type SecretUse } from '@malm/contracts';

import { api, malm, executionController } from './roles.ts';
import { organizations } from './organizations.ts';
import { enumValues, typedJson } from './typed-json.ts';
import {
  secretCheckStatusSchema,
  secretDestinationsSchema,
  secretKindSchema,
  secretStatusSchema,
  type SecretCheckStatus,
  type SecretKind,
  type SecretStatus,
} from './schemas.schema.ts';

/**
 * One customer secret. A value-only secret uses the `value` auth field.
 */
export const secrets = malm
  .table(
    'secrets',
    {
      id: uuid('id')
        .default(sql`uuidv7()`)
        .primaryKey(),
      org_id: uuid('org_id').notNull(),
      name: text('name').notNull(),
      use: text('use').$type<SecretUse>().notNull(),
      revision: integer('revision').default(1).notNull(),
      kind: text('kind').$type<SecretKind>().notNull(),
      auth: typedJson(secretAuthSchema, 'secrets.auth').notNull(),
      destinations: typedJson(secretDestinationsSchema, 'secrets.destinations').notNull(),
      encrypted_token: text('encrypted_token').notNull(),
      key_id: text('key_id').notNull(),
      status: text('status').$type<SecretStatus>().default('active').notNull(),
      check_status: text('check_status')
        .$type<SecretCheckStatus>()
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
      unique('secrets_org_id_name_key').on(table.org_id, table.name),
      // A selection points at a secret of its own organization, so the pair is the reference.
      unique('secrets_org_id_id_key').on(table.org_id, table.id),
      check('secrets_revision_check', sql`${table.revision} > 0`),
      check('secrets_kind_auth_check', sql`${table.kind} = ${table.auth}->>'type'`),
      check('secrets_use_check', sql.raw(`"use" IN (${enumValues(secretUseSchema)})`)),
      check('secrets_kind_check', sql.raw(`kind IN (${enumValues(secretKindSchema)})`)),
      check('secrets_status_check', sql.raw(`status IN (${enumValues(secretStatusSchema)})`)),
      check(
        'secrets_check_status_check',
        sql.raw(`check_status IN (${enumValues(secretCheckStatusSchema)})`),
      ),
      foreignKey({
        name: 'secrets_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      pgPolicy('secrets_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      // The controller reads the static and OAuth credentials of its own tenant.
      pgPolicy('secrets_controller', {
        as: 'permissive',
        for: 'select',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid AND kind IN ('static', 'oauth2') AND status = 'active'`,
      }),
      // It may only store a refreshed OAuth token (column grant in migration 0007).
      pgPolicy('secrets_controller_refresh', {
        as: 'permissive',
        for: 'update',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid AND kind = 'oauth2' AND status = 'active'`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid AND kind = 'oauth2' AND status = 'active'`,
      }),
    ],
  )
  .enableRLS();
