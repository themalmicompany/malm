import { sql, type SQL } from 'drizzle-orm';
import { ApiError } from '@malm/contracts';
import type { Transaction } from '../../database/connection.ts';
import type { executionStatusSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { executionRowSchema } from './records.schema.ts';
export { executionOnlyParamsSchema } from './records.schema.ts';

/**
 * The public `work_request.state` for each execution status. It is a copy of
 * the execution's progress, never a stored column: `queued` before work starts,
 * `started` while it runs, and the terminal status once it stops.
 */
export const workRequestStateForExecutionStatus: Record<
  z.infer<typeof executionStatusSchema>,
  'queued' | 'started' | 'finished' | 'failed' | 'cancelled'
> = {
  queued: 'queued',
  preparing: 'started',
  running: 'started',
  finalizing: 'started',
  stopping: 'started',
  unknown: 'started',
  completed: 'finished',
  failed: 'failed',
  cancelled: 'cancelled',
};

const workRequestStateSql = sql`CASE e.status ${sql.join(
  Object.entries(workRequestStateForExecutionStatus).map(
    ([status, state]) => sql`WHEN ${status} THEN ${state}`,
  ),
  sql` `,
)} END`;

/**
 * The public execution shape projected from the split tables. `executions`
 * holds the execution, `execution_requests` its current request; the request
 * is the source of the work request and its resources.
 */
export const executionRowProjection: SQL = sql`e.id,e.org_id,e.evaluation_id,
  e.config AS config_snapshot,e.inputs AS input_manifest,
  e.selection->'trials' AS selected_trials,e.selection->'manifest' AS selection_manifest,
  e.status,jsonb_set(r.request,'{state}',to_jsonb((${workRequestStateSql})::text)) AS work_request,
  r.resources AS resources,
  NULL::text AS worker_id,0 AS owner_epoch,e.cancel_requested_at,e.created_at,e.updated_at`;

/** Parse one projected execution row into the public contract. */
export const parseExecutionRow = (row: unknown) => executionRowSchema.parse(row);

/** Read the current execution row scoped to its tenant, evaluation and id. */
export const readExecutionRow = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
) => {
  const result = await client.execute(
    sql`SELECT ${executionRowProjection} FROM malm.executions e
      JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
      WHERE e.org_id=${org}::uuid AND e.evaluation_id=${evaluation}::uuid AND e.id=${execution}::uuid`,
  );
  return result.rows[0] ? parseExecutionRow(result.rows[0]) : null;
};

/** The evaluation an execution belongs to, scoped to the tenant. */
export const readExecutionEvaluationId = async (
  client: Transaction,
  org: string,
  execution: string,
) => {
  const result = await client.execute(
    sql`SELECT evaluation_id FROM malm.executions WHERE org_id=${org}::uuid AND id=${execution}::uuid`,
  );
  const row = result.rows[0]?.['evaluation_id'];
  if (typeof row !== 'string') {
    throw new ApiError(404, 'NOT_FOUND', 'Execution not found.');
  }
  return row;
};

/**
 * Returns the execution scoped to its tenant, evaluation and id. Each caller admits through its
 * own entrypoint and retired-request guard first, and writes the trace context into the request
 * JSON as it inserts that request, so this runs only for an admitted request.
 */
export const recordAdmittedExecution = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
) => {
  const result = await client.execute(
    sql`SELECT ${executionRowProjection} FROM malm.executions e
      JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
      WHERE e.org_id=${org}::uuid AND e.evaluation_id=${evaluation}::uuid AND e.id=${execution}::uuid`,
  );
  return parseExecutionRow(result.rows[0]);
};
