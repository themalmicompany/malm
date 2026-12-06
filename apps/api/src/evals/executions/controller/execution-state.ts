import { sql } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';

/**
 * The controller owns `execution_states`, its hot row. Submission may create it,
 * but a controller claim creates it too so no controller write is ever a silent
 * no-op when the row is missing.
 */
export const ensureControllerExecutionState = (
  client: Transaction,
  scope: { org_id: string; execution_id: string },
) =>
  client.execute(
    sql`INSERT INTO malm.execution_states(execution_id,org_id) VALUES(${scope.execution_id}::uuid,${scope.org_id}::uuid) ON CONFLICT (execution_id) DO NOTHING`,
  );
