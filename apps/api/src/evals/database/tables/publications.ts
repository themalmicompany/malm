import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  pgPolicy,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { publicationStateSchema } from '@malm/eval-contracts';

import { api, malm, operator } from './roles.ts';
import { organizations } from './organizations.ts';
import { evaluations } from './evaluations.ts';
import { executions } from './executions.ts';
import { enumValues, typedJson } from './typed-json.ts';
import {
  publicationSubjectKindSchema,
  publicationVisibilitySchema,
  type PublicationSubjectKind,
  type PublicationVisibility,
} from './schemas.schema.ts';

/** One published view of an evaluation or an execution. */
export const publications = malm
  .table(
    'publications',
    {
      id: uuid('id')
        .default(sql`uuidv7()`)
        .primaryKey(),
      org_id: uuid('org_id').notNull(),
      subject_kind: text('subject_kind').$type<PublicationSubjectKind>().notNull(),
      // Polymorphic by kind: the row points at `evaluations.id` or `executions.id`.
      subject_id: uuid('subject_id').notNull(),
      evaluation_subject_id: uuid('evaluation_subject_id').generatedAlwaysAs(
        sql`CASE WHEN subject_kind = 'evaluation' THEN subject_id END`,
      ),
      execution_subject_id: uuid('execution_subject_id').generatedAlwaysAs(
        sql`CASE WHEN subject_kind = 'execution' THEN subject_id END`,
      ),
      visibility: text('visibility').$type<PublicationVisibility>().default('private').notNull(),
      slug: text('slug').notNull(),
      state: typedJson(publicationStateSchema, 'publications.state').notNull(),
      published_by_kind: text('published_by_kind').notNull(),
      published_by_id: text('published_by_id').notNull(),
      published_at: timestamp('published_at', { withTimezone: true, precision: 3 }),
      withdrawn_at: timestamp('withdrawn_at', { withTimezone: true, precision: 3 }),
    },
    (table) => [
      unique('publications_slug_key').on(table.slug),
      index('publications_subject').on(table.org_id, table.subject_kind, table.subject_id),
      check(
        'publications_subject_kind_check',
        sql.raw(`subject_kind IN (${enumValues(publicationSubjectKindSchema)})`),
      ),
      check(
        'publications_visibility_check',
        sql.raw(`visibility IN (${enumValues(publicationVisibilitySchema)})`),
      ),
      foreignKey({
        name: 'publications_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'publications_org_id_evaluation_subject_id_fkey',
        columns: [table.org_id, table.evaluation_subject_id],
        foreignColumns: [evaluations.org_id, evaluations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'publications_org_id_execution_subject_id_fkey',
        columns: [table.org_id, table.execution_subject_id],
        foreignColumns: [executions.org_id, executions.id],
      }).onDelete('cascade'),
      pgPolicy('publications_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      // The publication service reconciles pending work across tenancies.
      pgPolicy('publications_operator', {
        as: 'permissive',
        for: 'select',
        to: operator,
        using: sql`true`,
      }),
    ],
  )
  .enableRLS();
