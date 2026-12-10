import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../database/connection.ts';
import type { controllerClaimSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { scopeControllerConnections } from './credential-gates.ts';
import { controllerCapacitySchema } from './ownership.schema.ts';
import { claimTrialAttempt } from './ownership.ts';

/** An execution's trials and automatic reviews share its `settings.concurrency`. */
export const executionBudgetFull = async (
  client: Transaction,
  { org_id, execution_id }: { org_id: string; execution_id: string },
) => {
  const capacity = controllerCapacitySchema.parse(
    (
      await client.execute(sql`SELECT
      (r.resources->>'concurrency')::numeric AS execution_capacity,
      (SELECT count(*) FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id AND a.controller_id IS NOT NULL AND a.released_at IS NULL)
      + (SELECT count(*) FROM malm.trial_actions t WHERE t.org_id=e.org_id AND t.execution_id=e.id AND t.automatic_action IS NOT NULL AND t.state IN ('queued','requested','unknown')) AS execution_held
      FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id WHERE e.org_id=${org_id}::uuid AND e.id=${execution_id}::uuid`)
    ).rows[0],
  );
  return capacity.execution_held >= capacity.execution_capacity;
};

/** Claim a queued trial only while its execution has a free slot; reviews hold slots too. */
export const claimTrialWithinBudget = async (
  pool: Database,
  claim: z.infer<typeof controllerClaimSchema>,
) => {
  const full = await pool.transaction(async (client) => {
    await scopeControllerConnections(client, claim.org_id);
    return executionBudgetFull(client, claim);
  });
  return full ? null : claimTrialAttempt(pool, claim);
};
