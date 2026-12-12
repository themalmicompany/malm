import { sql } from 'drizzle-orm';
import { check, foreignKey, pgPolicy, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { api, malm, executionController } from './roles.ts';
import { organizations } from './organizations.ts';
import { secrets } from './secrets.ts';

/**
 * One row per organization that runs trials somewhere other than Kubernetes; no
 * row means `kubernetes`. `secret_id` names the active `sandbox` secret holding
 * the provider's API key. The provider is a plain string so a Harbor upgrade
 * widens the choices without a migration; the API validates it on write.
 */
export const sandboxSelections = malm
  .table(
    'sandbox_selections',
    {
      org_id: uuid('org_id').primaryKey(),
      provider: text('provider').default('kubernetes').notNull(),
      secret_id: uuid('secret_id'),
      updated_at: timestamp('updated_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
    },
    (table) => [
      check('sandbox_selections_provider_check', sql`${table.provider} ~ '^[a-z][a-z0-9-]{0,63}$'`),
      foreignKey({
        name: 'sandbox_selections_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'sandbox_selections_org_id_secret_id_fkey',
        columns: [table.org_id, table.secret_id],
        foreignColumns: [secrets.org_id, secrets.id],
      }).onDelete('cascade'),
      pgPolicy('sandbox_selections_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      // The controller reads its organization's choice before it plans a sandbox.
      pgPolicy('sandbox_selections_controller', {
        as: 'permissive',
        for: 'select',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
      }),
    ],
  )
  .enableRLS();
