import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  pgPolicy,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  executionStatusSchema,
  hostedEvalConfigSchema,
  inputReferenceSchema,
  reviewAgentsSchema,
} from '@malm/eval-contracts';

import { api, malm, executionController, gateway, operator } from './roles.ts';
import { organizations } from './organizations.ts';
import { evaluations } from './evaluations.ts';
import { enumValues, typedJson } from './typed-json.ts';
import {
  actorKindSchema,
  storedExecutionSelectionSchema,
  type ActorKind,
  type ExecutionStatus,
} from './schemas.schema.ts';

/** One start of an evaluation. */
export const executions = malm
  .table(
    'executions',
    {
      id: uuid('id')
        .default(sql`uuidv7()`)
        .primaryKey(),
      org_id: uuid('org_id').notNull(),
      evaluation_id: uuid('evaluation_id').notNull(),
      config: typedJson(hostedEvalConfigSchema, 'executions.config').notNull(),
      inputs: typedJson(inputReferenceSchema, 'executions.inputs'),
      selection: typedJson(storedExecutionSelectionSchema, 'executions.selection').notNull(),
      status: text('status').$type<ExecutionStatus>().notNull(),
      /** Claude Code agents run on the Claude plan. */
      uses_plan_auth: boolean('uses_plan_auth').default(false).notNull(),
      /** Codex agents run on the ChatGPT plan. */
      uses_chatgpt_plan: boolean('uses_chatgpt_plan').default(false).notNull(),
      /** Claude reviews and analyses run on the Claude plan: it carries Claude agents and no Anthropic key serves reviews. */
      uses_plan_reviews: boolean('uses_plan_reviews').default(false).notNull(),
      /** Per config agent, the agent that reviews its trials, resolved once at submission; null when no review model is served. */
      review_agents: typedJson(reviewAgentsSchema, 'executions.review_agents')
        .default(sql`'[]'::jsonb`)
        .notNull(),
      current_request_id: uuid('current_request_id'),
      materialized_count: bigint('materialized_count', { mode: 'number' }).default(0).notNull(),
      is_materialized: boolean('is_materialized').default(true).notNull(),
      last_admission_at: timestamp('last_admission_at', { withTimezone: true, precision: 3 }),
      cancel_requested_at: timestamp('cancel_requested_at', { withTimezone: true, precision: 3 }),
      cancel_requested_by_kind: text('cancel_requested_by_kind').$type<ActorKind>(),
      cancel_requested_by_id: text('cancel_requested_by_id'),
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
      unique('executions_org_id_id_key').on(table.org_id, table.id),
      index('execution_history').on(table.org_id, table.evaluation_id, table.created_at, table.id),
      index('executions_queue')
        .on(
          sql`COALESCE(${table.last_admission_at}, ${table.created_at})`,
          table.created_at,
          table.id,
        )
        .where(
          sql`${table.is_materialized} AND ${table.cancel_requested_at} IS NULL AND ${table.status} IN ('queued', 'preparing', 'running')`,
        ),
      index('executions_materialization')
        .on(table.updated_at, table.id)
        .where(sql`NOT ${table.is_materialized}`),
      check('executions_status_check', sql.raw(`status IN (${enumValues(executionStatusSchema)})`)),
      check(
        'executions_created_by_kind_check',
        sql.raw(`created_by_kind IN (${enumValues(actorKindSchema)})`),
      ),
      check(
        'executions_cancel_requested_by_kind_check',
        sql.raw(
          `cancel_requested_by_kind IS NULL OR cancel_requested_by_kind IN (${enumValues(actorKindSchema)})`,
        ),
      ),
      check('executions_materialized_count_check', sql`${table.materialized_count} >= 0`),
      foreignKey({
        name: 'executions_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'executions_org_id_evaluation_id_fkey',
        columns: [table.org_id, table.evaluation_id],
        foreignColumns: [evaluations.org_id, evaluations.id],
      }).onDelete('cascade'),
      pgPolicy('executions_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      // The publication service reconciles pending work across tenancies.
      pgPolicy('executions_operator', {
        as: 'permissive',
        for: 'select',
        to: operator,
        using: sql`true`,
      }),
      pgPolicy('executions_controller', {
        as: 'permissive',
        for: 'all',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
      }),
      pgPolicy('executions_gateway', {
        as: 'permissive',
        for: 'select',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('executions_gateway_update', {
        as: 'permissive',
        for: 'update',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
    ],
  )
  .enableRLS();
