import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgPolicy,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import type { z } from 'zod';
import {
  analysisStatusSchema,
  checkpointReferenceSchema,
  controllerSavedReviewerSchema,
  evalAgentSchema,
} from '@malm/eval-contracts';
import {
  analysisAnchorSchema,
  analysisStoredSourceSchema,
} from '../../analysis/analysis.schema.ts';
import { modelBudgetSchema } from '../../model-gateway/gateway.schema.ts';

import { api, malm, executionController, gateway } from './roles.ts';
import { organizations } from './organizations.ts';
import { executions } from './executions.ts';
import { enumValues, typedJson } from './typed-json.ts';

const analysisStatusValueSchema = analysisStatusSchema.shape.status;

/** One report-level AI analysis of an execution. */
export const analyses = malm
  .table(
    'analyses',
    {
      id: uuid('id')
        .default(sql`uuidv7()`)
        .primaryKey(),
      org_id: uuid('org_id').notNull(),
      execution_id: uuid('execution_id').notNull(),
      request_id: uuid('request_id').notNull(),
      request_sha256: text('request_sha256').notNull(),
      source: typedJson(analysisStoredSourceSchema, 'analyses.source').notNull(),
      reviewer: typedJson(controllerSavedReviewerSchema, 'analyses.reviewer'),
      reviewer_index: integer('reviewer_index').notNull(),
      /** The agent that runs this analysis, resolved once at admission from the served review models. */
      reviewer_agent: typedJson(evalAgentSchema, 'analyses.reviewer_agent').notNull(),
      model_budget: typedJson(modelBudgetSchema, 'analyses.model_budget').notNull(),
      anchor: typedJson(analysisAnchorSchema, 'analyses.anchor'),
      output: typedJson(checkpointReferenceSchema, 'analyses.output'),
      reused_analysis_id: uuid('reused_analysis_id'),
      replaces_existing: boolean('replaces_existing').default(false).notNull(),
      bytes: bigint('bytes', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      operations: bigint('operations', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      reserved_bytes: bigint('reserved_bytes', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      reserved_operations: bigint('reserved_operations', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      status: text('status').$type<z.infer<typeof analysisStatusValueSchema>>().notNull(),
      controller_id: uuid('controller_id'),
      artifact_sha256: text('artifact_sha256'),
      input_sha256: text('input_sha256'),
      settings_sha256: text('settings_sha256'),
      message: text('message'),
      claimed_at: timestamp('claimed_at', { withTimezone: true, precision: 3 }),
      launch_granted_at: timestamp('launch_granted_at', { withTimezone: true, precision: 3 }),
      output_committed_at: timestamp('output_committed_at', { withTimezone: true, precision: 3 }),
      released_at: timestamp('released_at', { withTimezone: true, precision: 3 }),
      lease_expires_at: timestamp('lease_expires_at', { withTimezone: true, precision: 3 }),
      finished_at: timestamp('finished_at', { withTimezone: true, precision: 3 }),
      cancel_requested_at: timestamp('cancel_requested_at', { withTimezone: true, precision: 3 }),
      created_at: timestamp('created_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      updated_at: timestamp('updated_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
    },
    (table) => [
      index('analyses_pending')
        .on(table.status, table.created_at, table.id)
        .where(sql`${table.status} IN ('queued', 'preparing', 'running')`),
      index('analyses_source').on(table.org_id, table.execution_id, table.created_at),
      index('analyses_model_allocation').on(sql`(${table.model_budget}->'allocation'->>'id')`),
      check(
        'analyses_status_check',
        sql.raw(`status IN (${enumValues(analysisStatusValueSchema)})`),
      ),
      check('analyses_reviewer_index_check', sql`${table.reviewer_index} BETWEEN 0 AND 7`),
      check('analyses_sha256_check', sql`${table.request_sha256} ~ '^[a-f0-9]{64}$'`),
      check('analyses_bytes_check', sql`${table.bytes} >= 0`),
      check('analyses_operations_check', sql`${table.operations} >= 0`),
      check('analyses_reserved_bytes_check', sql`${table.reserved_bytes} >= 0`),
      check('analyses_reserved_operations_check', sql`${table.reserved_operations} >= 0`),
      foreignKey({
        name: 'analyses_org_id_fkey',
        columns: [table.org_id],
        foreignColumns: [organizations.id],
      }).onDelete('cascade'),
      foreignKey({
        name: 'analyses_org_id_execution_id_fkey',
        columns: [table.org_id, table.execution_id],
        foreignColumns: [executions.org_id, executions.id],
      }).onDelete('cascade'),
      pgPolicy('analyses_tenant', {
        as: 'permissive',
        for: 'all',
        to: api,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('analyses_controller', {
        as: 'permissive',
        for: 'all',
        to: executionController,
        using: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id', true)::uuid`,
      }),
      pgPolicy('analyses_gateway', {
        as: 'permissive',
        for: 'select',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
      pgPolicy('analyses_gateway_update', {
        as: 'permissive',
        for: 'update',
        to: gateway,
        using: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
        withCheck: sql`${table.org_id} = current_setting('malm.org_id')::uuid`,
      }),
    ],
  )
  .enableRLS();
