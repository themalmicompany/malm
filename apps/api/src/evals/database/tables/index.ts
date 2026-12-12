import { sql } from 'drizzle-orm';
import { boolean, check, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Machine-readable completion marker for one deployment: the migrator writes
 * the row, and workloads wait for it before serving. The baseline creates the
 * table; deploys write the row.
 */
export const malmSchemaComplete = pgTable(
  'malm_schema_complete',
  {
    id: boolean('id').primaryKey().default(true),
    artifact: text('artifact'),
    completed_at: timestamp('completed_at', { withTimezone: true, precision: 3 }).notNull(),
  },
  (table) => [check('malm_schema_complete_id_check', sql`${table.id}`)],
);

export * from './auth.ts';
export * from './organizations.ts';
export * from './secrets.ts';
export * from './sandbox-selections.ts';
export * from './evaluations.ts';
export * from './uploads.ts';
export * from './publications.ts';
export * from './executions.ts';
export * from './execution-requests.ts';
export * from './execution-states.ts';
export * from './attempts.ts';
export * from './trial-actions.ts';
export * from './analyses.ts';
export * from './report-timings.ts';
export * from './model-grants.ts';
export * from './model-prices.ts';
export * from './model-calls.ts';
export * from './schemas.schema.ts';
export * from './typed-json.ts';
export * from './roles.ts';
