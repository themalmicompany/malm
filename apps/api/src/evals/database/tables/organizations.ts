import { sql } from 'drizzle-orm';
import { check, foreignKey, pgPolicy, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { api, malm, authRole, executionController, gateway, operator } from './roles.ts';
import { organization } from './auth.ts';
import { enumValues } from './typed-json.ts';
import { organizationStatusSchema, type OrganizationStatus } from './schemas.schema.ts';

/**
 * One tenant. `id` is Better Auth's organization id, so the auth organization
 * and the Malm tenant cannot drift apart.
 */
export const organizations = malm
  .table(
    'organizations',
    {
      id: uuid('id')
        .default(sql`uuidv7()`)
        .primaryKey(),
      status: text('status').$type<OrganizationStatus>().default('active').notNull(),
      created_at: timestamp('created_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      updated_at: timestamp('updated_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
    },
    (table) => [
      check(
        'organizations_status_check',
        sql.raw(`status IN (${enumValues(organizationStatusSchema)})`),
      ),
      foreignKey({
        name: 'organizations_id_fkey',
        columns: [table.id],
        foreignColumns: [organization.id],
      }).onDelete('cascade'),
      pgPolicy('organizations_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.id} = current_setting('malm.org_id')::uuid`,
      }),
      // The controller locks its organization row before every attempt.
      pgPolicy('organizations_controller', {
        as: 'permissive',
        for: 'all',
        to: executionController,
        using: sql`${table.id} = current_setting('malm.org_id', true)::uuid`,
        withCheck: sql`${table.id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('organizations_gateway', {
        as: 'permissive',
        for: 'select',
        to: gateway,
        using: sql`${table.id} = current_setting('malm.org_id')::uuid`,
      }),
      // Row locking under RLS needs an UPDATE policy; the gateway only holds
      // `FOR SHARE` before authorizing a live model call.
      pgPolicy('organizations_gateway_lock', {
        as: 'permissive',
        for: 'update',
        to: gateway,
        using: sql`${table.id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.id} = current_setting('malm.org_id')::uuid`,
      }),
      // The operator suspends and resumes one organization by id.
      // The publication service reads the tenant status for every pending row.
      pgPolicy('organizations_operator_read', {
        as: 'permissive',
        for: 'select',
        to: operator,
        using: sql`true`,
      }),
      pgPolicy('organizations_operator', {
        as: 'permissive',
        for: 'all',
        to: operator,
        using: sql`${table.id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('organizations_auth_select', {
        as: 'permissive',
        for: 'select',
        to: authRole,
        using: sql`true`,
      }),
      pgPolicy('organizations_auth_insert', {
        as: 'permissive',
        for: 'insert',
        to: authRole,
        withCheck: sql`true`,
      }),
    ],
  )
  .enableRLS();
