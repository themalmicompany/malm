import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  checkpointReferenceSchema,
  executionStatusSchema,
  trialLaunchIntentSchema,
  trialPodIdentitySchema,
  trialRetentionStateSchema,
  type TrialRetentionState,
} from '@malm/eval-contracts';
import { modelBudgetSchema } from '../../model-gateway/gateway.schema.ts';
import { trialCaptureStateSchema } from '../../executions/controller/capture/trial-capture.schema.ts';

import { api, malm, executionController, gateway } from './roles.ts';
import { organizations } from './organizations.ts';
import { executions } from './executions.ts';
import { enumValues, typedJson } from './typed-json.ts';
import { attemptFailureSchema, type ExecutionStatus } from './schemas.schema.ts';

/** One try of a trial; a retry is a new attempt number on the same trial id. */
export const attempts = malm
  .table(
    'attempts',
    {
      execution_id: uuid('execution_id').notNull(),
      trial_id: text('trial_id').notNull(),
      attempt: integer('attempt').notNull(),
      org_id: uuid('org_id').notNull(),
      request_id: uuid('request_id').notNull(),
      request_sha256: text('request_sha256').notNull(),
      scenario_index: integer('scenario_index').notNull(),
      agent_index: integer('agent_index').notNull(),
      repetition: integer('repetition').notNull(),
      status: text('status').$type<ExecutionStatus>().notNull(),
      claimed_at: timestamp('claimed_at', { withTimezone: true, precision: 3 }),
      started_at: timestamp('started_at', { withTimezone: true, precision: 3 }),
      released_at: timestamp('released_at', { withTimezone: true, precision: 3 }),
      controller_id: uuid('controller_id'),
      controller_epoch: integer('controller_epoch').default(0).notNull(),
      lease_expires_at: timestamp('lease_expires_at', { withTimezone: true, precision: 3 }),
      launch_intent: typedJson(trialLaunchIntentSchema, 'attempts.launch_intent'),
      pod_identity: typedJson(trialPodIdentitySchema, 'attempts.pod_identity'),
      may_have_started: boolean('may_have_started').default(false).notNull(),
      failure: typedJson(attemptFailureSchema, 'attempts.failure'),
      capture: typedJson(trialCaptureStateSchema, 'attempts.capture'),
      checkpoint: typedJson(checkpointReferenceSchema, 'attempts.checkpoint'),
      retention_state: text('retention_state')
        .$type<TrialRetentionState>()
        .default('none')
        .notNull(),
      capture_committed_at: timestamp('capture_committed_at', {
        withTimezone: true,
        precision: 3,
      }),
      checkpoint_applied_at: timestamp('checkpoint_applied_at', {
        withTimezone: true,
        precision: 3,
      }),
      model_budget: typedJson(modelBudgetSchema, 'attempts.model_budget').notNull(),
      created_at: timestamp('created_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      updated_at: timestamp('updated_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
    },
    (table) => [
      primaryKey({
        name: 'attempts_pkey',
        columns: [table.execution_id, table.trial_id, table.attempt],
      }),
      uniqueIndex('one_live_attempt')
        .on(table.execution_id, table.trial_id)
        .where(sql`${table.released_at} IS NULL`),
      index('attempts_result_selection').on(
        table.org_id,
        table.execution_id,
        table.created_at,
        table.trial_id,
      ),
      index('attempts_pending')
        .on(table.org_id, table.execution_id, table.request_id, table.trial_id)
        .where(
          sql`${table.status} = 'queued' AND ${table.controller_id} IS NULL AND ${table.released_at} IS NULL`,
        ),
      index('attempts_active_capture')
        .on(table.org_id)
        .where(sql`${table.capture}->'active'->>'expires_at' IS NOT NULL`),
      index('attempts_reconciliation').on(
        table.controller_id,
        table.execution_id,
        table.trial_id,
        table.attempt,
      ),
      index('attempts_lease').on(table.lease_expires_at),
      index('attempts_model_allocation').on(sql`(${table.model_budget}->'allocation'->>'id')`),
      check('attempts_attempt_check', sql`${table.attempt} > 0`),
      check(
        'attempts_indices_check',
        sql`${table.scenario_index} >= 0 AND ${table.agent_index} >= 0 AND ${table.repetition} > 0`,
      ),
      check('attempts_status_check', sql.raw(`status IN (${enumValues(executionStatusSchema)})`)),
      check(
        'attempts_retention_state_check',
        sql.raw(`retention_state IN (${enumValues(trialRetentionStateSchema)})`),
      ),
      check('attempts_sha256_check', sql`${table.request_sha256} ~ '^[a-f0-9]{64}$'`),
      check('attempts_controller_epoch_check', sql`${table.controller_epoch} >= 0`),
      check(
        'attempts_controller_owner_check',
        sql`(${table.controller_id} IS NULL AND ${table.controller_epoch} = 0 AND ${table.lease_expires_at} IS NULL) OR (${table.controller_id} IS NOT NULL AND ${table.controller_epoch} > 0 AND ${table.lease_expires_at} IS NOT NULL)`,
      ),
      foreignKey({
        name: 'attempts_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'attempts_org_id_execution_id_fkey',
        columns: [table.org_id, table.execution_id],
        foreignColumns: [executions.org_id, executions.id],
      }).onDelete('cascade'),
      pgPolicy('attempts_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('attempts_controller', {
        as: 'permissive',
        for: 'all',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
      }),
      pgPolicy('attempts_gateway', {
        as: 'permissive',
        for: 'select',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('attempts_gateway_update', {
        as: 'permissive',
        for: 'update',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
    ],
  )
  .enableRLS();
