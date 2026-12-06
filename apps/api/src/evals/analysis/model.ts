import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../database/connection.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { modelRouteForAgent } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { controllerModelScopeSchema } from '../model-gateway/gateway.schema.ts';
import { modelRowSchema } from '../model-gateway/gateway.schema.ts';
import { ModelError } from '../model-gateway/limits.ts';
import { withAnalysisController } from './controller.ts';

/** An analyst has its own allocation and reviewer route; task/grading budgets are never selected. */
export const withAnalysisModelAttempt = async <T>(
  pool: Database,
  scope: z.infer<typeof controllerModelScopeSchema>,
  work: (client: Transaction, row: z.infer<typeof modelRowSchema>) => Promise<T>,
  settlement = false,
) => {
  const context = await pool.transaction(async (client) => {
    await client.execute(sql`SELECT set_config('malm.org_id', ${scope.org_id}, true)`);
    return client.execute(sql`SELECT e.evaluation_id FROM malm.analyses a
      JOIN malm.executions e ON e.org_id=a.org_id AND e.id=a.execution_id
      WHERE a.org_id=${scope.org_id} AND a.id=${scope.request_id} AND a.execution_id=${scope.execution_id}`);
  });
  const evaluation = context.rows[0]?.['evaluation_id'];
  if (
    typeof evaluation !== 'string' ||
    scope.controller_epoch !== 1 ||
    scope.purpose !== 'analysis' ||
    scope.credential_policy?.length
  ) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  return withAnalysisController(
    pool,
    {
      org_id: scope.org_id,
      evaluation_id: evaluation,
      execution_id: scope.execution_id,
      request_id: scope.request_id,
      controller_id: scope.controller_id,
      action_revision: 1,
    },
    async (client, row) => {
      const active = await client.execute(sql`SELECT current_user='malm_gateway'
        AND status='active' AS live
        FROM malm.organizations WHERE id=${scope.org_id}`);
      const reviewer = row.source.config.agents[row.reviewer_index];
      const route = reviewer ? modelRouteForAgent(reviewer) : null;
      if (
        !reviewer ||
        !route ||
        !row.anchor ||
        row.anchor.trial_id !== scope.trial_id ||
        row.anchor.attempt !== scope.attempt ||
        canonicalJson(toJsonValue(route)).hash !==
          canonicalJson(
            toJsonValue({
              provider: scope.provider,
              operation: scope.operation,
              model: scope.model,
            }),
          ).hash ||
        (!settlement &&
          (active.rows[0]?.['live'] !== true ||
            row.status !== 'running' ||
            row.cancel_requested_at ||
            !row.reviewer?.launch_requested ||
            row.reviewer.stop_proof ||
            row.reviewer.release_proof))
      ) {
        throw new ModelError('MODEL_SCOPE_INVALID');
      }
      return work(
        client,
        modelRowSchema.parse({
          org_id: row.org_id,
          action_revision: 1,
          model_budget: row.model_budget,
          config_snapshot: { agents: [reviewer] },
          selected_trials: [{ ...row.anchor, coding_agent_index: 0 }],
        }),
      );
    },
    { settlement },
  );
};
