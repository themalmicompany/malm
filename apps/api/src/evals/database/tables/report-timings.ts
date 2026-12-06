import { sql } from 'drizzle-orm';
import { foreignKey, pgPolicy, primaryKey, timestamp, uuid } from 'drizzle-orm/pg-core';

import { malm, executionController } from './roles.ts';
import { organizations } from './organizations.ts';
import { executions } from './executions.ts';

/** One row per report request revision; `request_id` is that revision's identity. */
export const reportTimings = malm
  .table(
    'report_timings',
    {
      execution_id: uuid('execution_id').notNull(),
      request_id: uuid('request_id').notNull(),
      org_id: uuid('org_id').notNull(),
      claimed_at: timestamp('claimed_at', { withTimezone: true, precision: 3 }),
      committed_at: timestamp('committed_at', { withTimezone: true, precision: 3 }),
    },
    (table) => [
      primaryKey({
        name: 'report_timings_pkey',
        columns: [table.execution_id, table.request_id],
      }),
      foreignKey({
        name: 'report_timings_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'report_timings_org_id_execution_id_fkey',
        columns: [table.org_id, table.execution_id],
        foreignColumns: [executions.org_id, executions.id],
      }).onDelete('cascade'),
      pgPolicy('report_timings_controller', {
        as: 'permissive',
        for: 'all',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
      }),
    ],
  )
  .enableRLS();
