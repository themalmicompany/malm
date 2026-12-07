import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Database, Transaction } from '../../database/connection.ts';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import { modelRouteForAgent, trialForId } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { controllerModelScopeSchema } from './gateway.schema.ts';
import {
  controllerModelRowSchema,
  controllerModelNonceRowSchema,
  modelRowSchema,
} from './gateway.schema.ts';
import { requireFreshControllerModelGrant } from './redis.ts';
import { ModelError } from './limits.ts';
import { withAnalysisModelAttempt } from '../analysis/model.ts';

type Scope = z.infer<typeof controllerModelScopeSchema>;

/** The model role can see controller ownership but cannot coordinate or launch work. */
export const withControllerModelAttempt = <T>(
  pool: Database,
  scope: Scope,
  work: (client: Transaction, row: z.infer<typeof modelRowSchema>) => Promise<T>,
  settlement = false,
) =>
  scope.purpose === 'analysis'
    ? withAnalysisModelAttempt(pool, scope, work, settlement)
    : pool
        .transaction(async (client) => {
          // The gateway reads the tenant's execution state through the tenant policies.
          await client.execute(sql`SELECT set_config('malm.org_id', ${scope.org_id}, true)`);
          await client.execute(
            sql`SELECT id FROM malm.organizations WHERE id=${scope.org_id}::uuid FOR SHARE`,
          );
          await client.execute(
            sql`SELECT id FROM malm.executions WHERE org_id=${scope.org_id} AND id=${scope.execution_id} FOR SHARE`,
          );
          const reviewing = scope.purpose === 'judge';
          const budget = reviewing
            ? sql`SELECT t.model_budget,(r.request->>'action_revision')::int AS action_revision FROM malm.trial_actions t JOIN malm.execution_requests r ON r.org_id=t.org_id AND r.id=t.request_id WHERE t.org_id=${scope.org_id} AND t.execution_id=${scope.execution_id} AND t.request_id=${scope.request_id} AND t.trial_id=${scope.trial_id} AND t.attempt=${scope.attempt} FOR UPDATE OF t`
            : sql`SELECT a.model_budget FROM malm.attempts a WHERE a.org_id=${scope.org_id} AND a.execution_id=${scope.execution_id} AND a.request_id=${scope.request_id} AND a.trial_id=${scope.trial_id} AND a.attempt=${scope.attempt} AND a.controller_id=${scope.controller_id} AND a.controller_epoch=${scope.controller_epoch} FOR UPDATE`;
          const selected = await client.execute(budget);
          const result =
            await client.execute(sql`SELECT e.config AS config_snapshot,e.review_agents,
    o.status='active'
      AND e.cancel_requested_at IS NULL AND e.current_request_id=${scope.request_id}
      AND e.status IN ('preparing','running','finalizing') AS live,
    CASE WHEN ${reviewing} THEN EXISTS(
      SELECT 1 FROM malm.trial_actions t WHERE t.org_id=e.org_id AND t.execution_id=e.id
        AND t.request_id=${scope.request_id} AND t.trial_id=${scope.trial_id} AND t.attempt=${scope.attempt}
        AND t.state='requested' AND t.reviewer->'launch_requested'='true'::jsonb
        AND t.reviewer->'stop_proof'='null'::jsonb AND t.reviewer->'release_proof'='null'::jsonb
        AND ((r.request->>'action'='judge' AND st.action->>'phase'='saved'
          AND st.action->>'state'='requested'
          AND st.action->'scope'->>'controller_id'=${scope.controller_id}
          AND st.action->'scope'->>'action_revision'=${String(scope.controller_epoch)}
          AND (st.action->>'lease_expires_at')::timestamptz>clock_timestamp())
        OR (r.request->>'action' IN ('execute','rerun') AND t.automatic_action->>'automatic_trial_id'=t.trial_id
          AND t.automatic_action->>'state'='requested'
          AND t.automatic_action->'scope'->>'controller_id'=${scope.controller_id}
          AND t.automatic_action->'scope'->>'action_revision'=${String(scope.controller_epoch)}
          AND (t.automatic_action->>'lease_expires_at')::timestamptz>clock_timestamp()))
    ) ELSE EXISTS(
      SELECT 1 FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id
        AND a.request_id=${scope.request_id} AND a.trial_id=${scope.trial_id} AND a.attempt=${scope.attempt}
        AND a.controller_id=${scope.controller_id} AND a.controller_epoch=${scope.controller_epoch}
        AND a.lease_expires_at>clock_timestamp() AND a.may_have_started
        AND a.status='running' AND a.released_at IS NULL AND r.request->>'action' IN ('execute','rerun')
    ) END AS owned,
    (r.request->>'action_revision')::int AS action_revision
    FROM malm.executions e
    JOIN malm.organizations o ON o.id=e.org_id
    JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
    LEFT JOIN malm.execution_states st ON st.org_id=e.org_id AND st.execution_id=e.id
    WHERE current_user='malm_gateway' AND e.org_id=${scope.org_id} AND e.id=${scope.execution_id}`);
          const row = controllerModelRowSchema.safeParse(result.rows[0]);
          if (
            !row.success ||
            !selected.rows.length ||
            (!settlement && (!row.data.live || !row.data.owned))
          ) {
            throw new ModelError('MODEL_SCOPE_INVALID');
          }
          const trial = trialForId(scope.execution_id, row.data.config_snapshot, scope.trial_id);
          // A review speaks to the persisted reviewer route; the task route is unchanged.
          const routes = reviewing ? row.data.review_agents : row.data.config_snapshot.agents;
          const agent = trial && routes[trial.coding_agent_index];
          if (
            !trial ||
            !agent ||
            canonicalJson(toJsonValue(modelRouteForAgent(agent))).hash !==
              canonicalJson(
                toJsonValue({
                  provider: scope.provider,
                  operation: scope.operation,
                  model: scope.model,
                }),
              ).hash
          ) {
            throw new ModelError('MODEL_SCOPE_INVALID');
          }
          const parsed = modelRowSchema.parse({
            org_id: scope.org_id,
            config_snapshot: row.data.config_snapshot,
            selected_trials: [
              {
                trial_id: trial.trial_id,
                scenario_id: trial.scenario_id,
                coding_agent_index: trial.coding_agent_index,
                repetition: trial.repetition,
                attempt: scope.attempt,
              },
            ],
            action_revision: selected.rows[0]?.['action_revision'] ?? row.data.action_revision,
            model_budget: selected.rows[0]?.['model_budget'],
          });
          return work(client, parsed);
        })
        .catch((error: unknown) => {
          if (error instanceof ModelError) {
            throw error;
          }
          throw new ModelError('MODEL_UNAVAILABLE', { cause: error });
        });

/** Opaque pod credentials resolve to one immutable scope; no worker token is accepted here. */
export const resolveControllerModelNonce = async (pool: Database, redis: Redis, nonce: string) => {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(nonce)) {
    throw new ModelError('MODEL_GRANT_INVALID');
  }
  // The nonce is opaque and has no tenant yet, so a definer function resolves the
  // one grant before forced tenant policies apply.
  const result = await pool.execute(
    sql`SELECT scope,issued_at FROM malm.resolve_model_grant(${sha256(Buffer.from(nonce))})`,
  );
  const row = controllerModelNonceRowSchema.safeParse(result.rows[0]);
  if (!row.success) {
    throw new ModelError('MODEL_GRANT_INVALID');
  }
  const epoch = await requireFreshControllerModelGrant(redis, row.data.issued_at);
  return { scope: row.data.scope, redis_run_id: epoch };
};
