import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  checkpointReferenceSchema,
  controllerExecutionActionSchema,
  controllerSavedReviewerSchema,
  controllerSavedTrialHeadSchema,
} from '@malm/eval-contracts';
import { modelBudgetSchema } from '../../model-gateway/gateway.schema.ts';

import { api, malm, executionController, gateway } from './roles.ts';
import { organizations } from './organizations.ts';
import { executions } from './executions.ts';
import { attempts } from './attempts.ts';
import { enumValues, typedJson } from './typed-json.ts';
import {
  trialActionKindSchema,
  trialActionStateSchema,
  type TrialActionKind,
  type TrialActionState,
} from './schemas.schema.ts';

/** One saved-action unit of work over one attempt: grading, reviewing or rendering. */
export const trialActions = malm
  .table(
    'trial_actions',
    {
      execution_id: uuid('execution_id').notNull(),
      request_id: uuid('request_id').notNull(),
      request_sha256: text('request_sha256'),
      trial_id: text('trial_id').notNull(),
      org_id: uuid('org_id').notNull(),
      attempt: integer('attempt').notNull(),
      kind: text('kind').$type<TrialActionKind>().notNull(),
      state: text('state').$type<TrialActionState>().default('queued').notNull(),
      grade_id: uuid('grade_id').notNull(),
      native_checkpoint: typedJson(
        checkpointReferenceSchema,
        'trial_actions.native_checkpoint',
      ).notNull(),
      baseline_checkpoint: typedJson(
        checkpointReferenceSchema,
        'trial_actions.baseline_checkpoint',
      ),
      checkpoint: typedJson(checkpointReferenceSchema, 'trial_actions.checkpoint'),
      outcome: typedJson(controllerSavedTrialHeadSchema, 'trial_actions.outcome'),
      reviewer: typedJson(controllerSavedReviewerSchema, 'trial_actions.reviewer'),
      model_budget: typedJson(modelBudgetSchema, 'trial_actions.model_budget').notNull(),
      automatic_action: typedJson(
        controllerExecutionActionSchema,
        'trial_actions.automatic_action',
      ),
      created_at: timestamp('created_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      claimed_at: timestamp('claimed_at', { withTimezone: true, precision: 3 }),
      launch_granted_at: timestamp('launch_granted_at', { withTimezone: true, precision: 3 }),
      committed_at: timestamp('committed_at', { withTimezone: true, precision: 3 }),
    },
    (table) => [
      primaryKey({
        name: 'trial_actions_pkey',
        columns: [table.execution_id, table.request_id, table.trial_id],
      }),
      unique('trial_actions_grade_id_key').on(table.execution_id, table.grade_id),
      index('trial_actions_latest')
        .on(table.org_id, table.execution_id, table.trial_id, table.created_at)
        .where(sql`${table.state} = 'verified'`),
      index('trial_actions_model_allocation').on(sql`(${table.model_budget}->'allocation'->>'id')`),
      check('trial_actions_attempt_check', sql`${table.attempt} > 0`),
      check(
        'trial_actions_sha256_check',
        sql`${table.request_sha256} IS NULL OR ${table.request_sha256} ~ '^[a-f0-9]{64}$'`,
      ),
      check('trial_actions_kind_check', sql.raw(`kind IN (${enumValues(trialActionKindSchema)})`)),
      check(
        'trial_actions_state_check',
        sql.raw(`state IN (${enumValues(trialActionStateSchema)})`),
      ),
      foreignKey({
        name: 'trial_actions_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'trial_actions_org_id_execution_id_fkey',
        columns: [table.org_id, table.execution_id],
        foreignColumns: [executions.org_id, executions.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'trial_actions_attempt_fkey',
        columns: [table.execution_id, table.trial_id, table.attempt],
        foreignColumns: [attempts.execution_id, attempts.trial_id, attempts.attempt],
      }).onDelete('cascade'),
      pgPolicy('trial_actions_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('trial_actions_controller', {
        as: 'permissive',
        for: 'all',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
      }),
      pgPolicy('trial_actions_gateway_select', {
        as: 'permissive',
        for: 'select',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('trial_actions_gateway_update', {
        as: 'permissive',
        for: 'update',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
    ],
  )
  .enableRLS();
