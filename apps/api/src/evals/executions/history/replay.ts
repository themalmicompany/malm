import { sql } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';

import { ApiError } from '@malm/contracts';
import { executionRowProjection, parseExecutionRow } from '../records.ts';

/**
 * Resolve a resubmitted submission by its `(org_id, request_id)` idempotency key.
 * The same request id with the same inputs returns the first execution; the same
 * request id with different inputs is a conflict. Another org's key is separate.
 */
export const readInitialSubmissionReplay = async (
  client: Transaction,
  orgId: string,
  requestId: string,
  requestHash: string,
) => {
  const result = await client.execute(
    sql`SELECT ${executionRowProjection},lookup.request_sha256 AS request_sha256
      FROM malm.execution_requests lookup
      JOIN malm.executions e ON e.org_id=lookup.org_id AND e.id=lookup.execution_id
      JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
      WHERE lookup.org_id=${orgId}::uuid AND lookup.id=${requestId}::uuid`,
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  if (row['request_sha256'] !== requestHash) {
    throw new ApiError(
      409,
      'EXECUTION_REQUEST_CONFLICT',
      'Request ID already belongs to different inputs.',
    );
  }
  return parseExecutionRow(row);
};
