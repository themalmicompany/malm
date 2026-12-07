import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  pgPolicy,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  checkpointReferenceSchema,
  controllerExecutionActionSchema,
  controllerExecutionResultHeadSchema,
  controllerPreparedImageSchema,
  executionCapacityWaitSchema,
  preparedEvalCandidateSchema,
} from '@malm/eval-contracts';

import { api, malm, executionController, gateway } from './roles.ts';
import { organizations } from './organizations.ts';
import { executions } from './executions.ts';
import { typedJson } from './typed-json.ts';

/**
 * The controller hot row: one per execution, written by the controller alone.
 * The queue indexes that used to live on the execution move here.
 */
export const executionStates = malm
  .table(
    'execution_states',
    {
      execution_id: uuid('execution_id').primaryKey(),
      org_id: uuid('org_id').notNull(),
      action: typedJson(controllerExecutionActionSchema, 'execution_states.action'),
      preparation: typedJson(preparedEvalCandidateSchema, 'execution_states.preparation'),
      prepared_image: typedJson(controllerPreparedImageSchema, 'execution_states.prepared_image'),
      preparation_claimed_at: timestamp('preparation_claimed_at', {
        withTimezone: true,
        precision: 3,
      }),
      launch_requested_at: timestamp('launch_requested_at', {
        withTimezone: true,
        precision: 3,
      }),
      checkpoint: typedJson(checkpointReferenceSchema, 'execution_states.checkpoint'),
      result_head: typedJson(controllerExecutionResultHeadSchema, 'execution_states.result_head'),
      capacity_wait: typedJson(executionCapacityWaitSchema, 'execution_states.capacity_wait'),
      last_event_seq: integer('last_event_seq').default(0).notNull(),
      last_event_sha256: text('last_event_sha256'),
      uploaded_bytes: bigint('uploaded_bytes', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      upload_operations: integer('upload_operations').default(0).notNull(),
      reserved_bytes: bigint('reserved_bytes', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      reserved_operations: integer('reserved_operations').default(0).notNull(),
      updated_at: timestamp('updated_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
    },
    (table) => [
      index('execution_states_queue')
        .on(table.updated_at, table.execution_id)
        .where(sql`${table.preparation} IS NULL AND ${table.action} IS NULL`),
      index('execution_states_controller')
        .on(sql`(${table.action}->'scope'->>'controller_id')`, table.execution_id)
        .where(sql`${table.action} IS NOT NULL AND ${table.action}->>'state' <> 'finished'`),
      index('execution_states_report_queue')
        .on(table.updated_at, table.execution_id)
        .where(sql`${table.action}->>'state' = 'finished'`),
      check('execution_states_last_event_seq_check', sql`${table.last_event_seq} >= 0`),
      check('execution_states_uploaded_bytes_check', sql`${table.uploaded_bytes} >= 0`),
      check('execution_states_upload_operations_check', sql`${table.upload_operations} >= 0`),
      check('execution_states_reserved_bytes_check', sql`${table.reserved_bytes} >= 0`),
      check('execution_states_reserved_operations_check', sql`${table.reserved_operations} >= 0`),
      check(
        'execution_states_last_event_sha256_check',
        sql`${table.last_event_sha256} IS NULL OR ${table.last_event_sha256} ~ '^[a-f0-9]{64}$'`,
      ),
      foreignKey({
        name: 'execution_states_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'execution_states_org_id_execution_id_fkey',
        columns: [table.org_id, table.execution_id],
        foreignColumns: [executions.org_id, executions.id],
      }).onDelete('cascade'),
      pgPolicy('execution_states_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('execution_states_controller', {
        as: 'permissive',
        for: 'all',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
      }),
      // The gateway reads saved-action state to authorize one live model call.
      pgPolicy('execution_states_gateway', {
        as: 'permissive',
        for: 'select',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
    ],
  )
  .enableRLS();
