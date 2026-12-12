import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../database/connection.ts';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import { modelRouteForAgent, trialForId, type EvalAgent } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { controllerModelScopeSchema } from './gateway.schema.ts';
import {
  controllerModelRowSchema,
  controllerModelGrantRowSchema,
  modelRowSchema,
} from './gateway.schema.ts';
import { ModelError } from './limits.ts';
import { withAnalysisModelAttempt } from '../analysis/model.ts';

type Scope = z.infer<typeof controllerModelScopeSchema>;

const lockTenant = async (client: Transaction, scope: Scope) => {
  // The gateway reads the tenant's execution state through the tenant policies.
  await client.execute(sql`SELECT set_config('malm.org_id', ${scope.org_id}, true)`);
  await client.execute(
    sql`SELECT id FROM malm.organizations WHERE id=${scope.org_id}::uuid FOR SHARE`,
  );
  await client.execute(
    sql`SELECT id FROM malm.executions WHERE org_id=${scope.org_id} AND id=${scope.execution_id} FOR SHARE`,
  );
};

const ownerQuery = (scope: Scope, reviewing: boolean) =>
  reviewing
    ? sql`SELECT (r.request->>'action_revision')::int AS action_revision FROM malm.trial_actions t JOIN malm.execution_requests r ON r.org_id=t.org_id AND r.id=t.request_id WHERE t.org_id=${scope.org_id} AND t.execution_id=${scope.execution_id} AND t.request_id=${scope.request_id} AND t.trial_id=${scope.trial_id} AND t.attempt=${scope.attempt}`
    : sql`SELECT 1 FROM malm.attempts a WHERE a.org_id=${scope.org_id} AND a.execution_id=${scope.execution_id} AND a.request_id=${scope.request_id} AND a.trial_id=${scope.trial_id} AND a.attempt=${scope.attempt} AND a.controller_id=${scope.controller_id} AND a.controller_epoch=${scope.controller_epoch}`;

const executionQuery = (scope: Scope, reviewing: boolean) => sql`SELECT e.config AS config_snapshot,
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
    WHERE current_user='malm_gateway' AND e.org_id=${scope.org_id} AND e.id=${scope.execution_id}`;

const ownedRow = (
  selected: { rows: Record<string, unknown>[] },
  result: { rows: Record<string, unknown>[] },
) => {
  const row = controllerModelRowSchema.safeParse(result.rows[0]);
  if (!row.success || !selected.rows.length || !row.data.live || !row.data.owned) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  return row.data;
};

const agentRouteMatches = (scope: Scope, agent: EvalAgent) =>
  canonicalJson(toJsonValue(modelRouteForAgent(agent))).hash ===
  canonicalJson(
    toJsonValue({ provider: scope.provider, operation: scope.operation, model: scope.model }),
  ).hash;

const checkedRoute = (
  scope: Scope,
  selected: { rows: Record<string, unknown>[] },
  result: { rows: Record<string, unknown>[] },
) => {
  const row = ownedRow(selected, result);
  const trial = trialForId(scope.execution_id, row.config_snapshot, scope.trial_id);
  // A review speaks to its own trial's agent route, with the same model and credential.
  const agent = trial && row.config_snapshot.agents[trial.coding_agent_index];
  if (!trial || !agent || !agentRouteMatches(scope, agent)) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  return {
    trial,
    actionRevision: selected.rows[0]?.['action_revision'] ?? row.action_revision,
    config: row.config_snapshot,
  };
};

const attemptRow = (
  scope: Scope,
  route: ReturnType<typeof checkedRoute>,
): z.infer<typeof modelRowSchema> =>
  modelRowSchema.parse({
    org_id: scope.org_id,
    config_snapshot: route.config,
    selected_trials: [
      {
        trial_id: route.trial.trial_id,
        scenario_id: route.trial.scenario_id,
        coding_agent_index: route.trial.coding_agent_index,
        repetition: route.trial.repetition,
        attempt: scope.attempt,
      },
    ],
    action_revision: route.actionRevision,
  });

const controllerAttempt = async <T>(
  client: Transaction,
  scope: Scope,
  work: (client: Transaction, row: z.infer<typeof modelRowSchema>) => Promise<T>,
) => {
  await lockTenant(client, scope);
  const reviewing = scope.purpose === 'judge';
  const selected = await client.execute(ownerQuery(scope, reviewing));
  const result = await client.execute(executionQuery(scope, reviewing));
  return work(client, attemptRow(scope, checkedRoute(scope, selected, result)));
};

/** The model role can see controller ownership but cannot coordinate or launch work. */
export const withControllerModelAttempt = <T>(
  pool: Database,
  scope: Scope,
  work: (client: Transaction, row: z.infer<typeof modelRowSchema>) => Promise<T>,
) =>
  scope.purpose === 'analysis'
    ? withAnalysisModelAttempt(pool, scope, work)
    : pool
        .transaction((client) => controllerAttempt(client, scope, work))
        .catch((error: unknown) => {
          if (error instanceof ModelError) {
            throw error;
          }
          throw new ModelError('MODEL_UNAVAILABLE', { cause: error });
        });

/** Opaque pod credentials resolve to one immutable scope; no worker token is accepted here. */
export const resolveControllerModelNonce = async (pool: Database, nonce: string) => {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(nonce)) {
    throw new ModelError('MODEL_GRANT_INVALID');
  }
  // The nonce is opaque and has no tenant yet, so a definer function resolves the
  // one grant before forced tenant policies apply.
  const result = await pool.execute(
    sql`SELECT scope FROM malm.resolve_model_grant(${sha256(Buffer.from(nonce))})`,
  );
  const row = controllerModelGrantRowSchema.safeParse(result.rows[0]);
  if (!row.success) {
    throw new ModelError('MODEL_GRANT_INVALID');
  }
  return row.data.scope;
};
