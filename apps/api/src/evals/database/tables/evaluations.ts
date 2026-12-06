import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgPolicy,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { hostedEvalConfigSchema, inputReferenceSchema } from '@malm/eval-contracts';

import { api, malm } from './roles.ts';
import { organizations } from './organizations.ts';
import { enumValues, typedJson } from './typed-json.ts';
import { actorKindSchema, type ActorKind } from './schemas.schema.ts';

/** The saved definition a user writes (`eval.json`), stored with its server revision. */
export const evaluations = malm
  .table(
    'evaluations',
    {
      id: uuid('id')
        .default(sql`uuidv7()`)
        .primaryKey(),
      org_id: uuid('org_id').notNull(),
      name: text('name').generatedAlwaysAs(sql`config->>'name'`),
      config: typedJson(hostedEvalConfigSchema, 'evaluations.config').notNull(),
      revision: integer('revision').default(1).notNull(),
      inputs: typedJson(inputReferenceSchema, 'evaluations.inputs'),
      created_by_kind: text('created_by_kind').$type<ActorKind>().notNull(),
      created_by_id: text('created_by_id').notNull(),
      created_at: timestamp('created_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      updated_at: timestamp('updated_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
    },
    (table) => [
      unique('evaluations_org_id_id_key').on(table.org_id, table.id),
      index('evaluation_history').on(table.org_id, table.created_at, table.id),
      check('evaluations_revision_check', sql`${table.revision} > 0`),
      check(
        'evaluations_created_by_kind_check',
        sql.raw(`created_by_kind IN (${enumValues(actorKindSchema)})`),
      ),
      check('evaluations_name_check', sql`length(${table.name}) BETWEEN 1 AND 120`),
      foreignKey({
        name: 'evaluations_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      pgPolicy('evaluations_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
    ],
  )
  .enableRLS();
