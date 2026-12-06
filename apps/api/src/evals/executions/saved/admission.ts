import { sql } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';
import { ApiError } from '@malm/contracts';
import { executionRowProjection, parseExecutionRow } from '../records.ts';

/**
 * Resolve a saved-action request before admitting it. The current request with
 * the same id replays; an older request id is retired evidence, never new work.
 */
export const readSavedReplay = async (
  action: 'grade' | 'rerun' | 'render' | 'judge',
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  request: string,
  hash: string,
) => {
  const result = await client.execute(
    sql`SELECT ${executionRowProjection} FROM malm.executions e
      JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
      WHERE e.org_id=${org}::uuid AND e.evaluation_id=${evaluation}::uuid AND e.id=${execution}::uuid`,
  );
  const row = result.rows[0];
  if (!row) {
    throw new ApiError(404, 'NOT_FOUND', 'Execution not found.');
  }
  const current = parseExecutionRow(row);
  if (current.work_request.request_id === request) {
    if (current.work_request.action !== action || current.work_request.request_hash !== hash) {
      throw new ApiError(
        409,
        'EXECUTION_REQUEST_CONFLICT',
        'Request ID already belongs to different work.',
      );
    }
    return current;
  }
  const prior = await client.execute(
    sql`SELECT 1 FROM malm.execution_requests WHERE org_id=${org}::uuid AND execution_id=${execution}::uuid AND id=${request}::uuid`,
  );
  if (prior.rows.length) {
    throw new ApiError(
      409,
      'EXECUTION_REQUEST_RETIRED',
      'This request is historical. Read its retained evidence; do not replay it as new work.',
    );
  }
  return null;
};
