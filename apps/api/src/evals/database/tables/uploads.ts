import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  pgPolicy,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { uploadStateSchema } from '../../inputs/inputs.schema.ts';

import { api, malm } from './roles.ts';
import { organizations } from './organizations.ts';
import { evaluations } from './evaluations.ts';
import { typedJson } from './typed-json.ts';

/** One input upload plan for an evaluation; completed rows keep the sealed inventory. */
export const uploads = malm
  .table(
    'uploads',
    {
      id: uuid('id')
        .default(sql`uuidv7()`)
        .primaryKey(),
      org_id: uuid('org_id').notNull(),
      evaluation_id: uuid('evaluation_id').notNull(),
      state: typedJson(uploadStateSchema, 'uploads.state'),
      bytes: bigint('bytes', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      operations: integer('operations').default(0).notNull(),
      created_at: timestamp('created_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      completed_at: timestamp('completed_at', { withTimezone: true, precision: 3 }),
    },
    (table) => [
      unique('uploads_org_id_id_key').on(table.org_id, table.id),
      index('uploads_active')
        .on(table.org_id, table.evaluation_id)
        .where(sql`${table.completed_at} IS NULL`),
      check('uploads_bytes_check', sql`${table.bytes} >= 0`),
      check('uploads_operations_check', sql`${table.operations} >= 0`),
      foreignKey({
        name: 'uploads_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'uploads_org_id_evaluation_id_fkey',
        columns: [table.org_id, table.evaluation_id],
        foreignColumns: [evaluations.org_id, evaluations.id],
      }).onDelete('cascade'),
      pgPolicy('uploads_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
    ],
  )
  .enableRLS();
