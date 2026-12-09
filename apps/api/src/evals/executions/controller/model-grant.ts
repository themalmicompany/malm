import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import { v4 as randomUUID } from 'uuid';
import type { z } from 'zod';
import {
  controllerModelScopeSchema,
  modelBudgetSchema,
  controllerModelGrantRowSchema,
} from '../../model-gateway/gateway.schema.ts';
import { withControllerAttempt } from './ownership.ts';
import { controllerCredentialsLive, scopeControllerConnections } from './credential-gates.ts';
import { withSavedControllerAction } from './actions/automatic-judge.ts';
import { withAnalysisController } from '../../analysis/controller.ts';

type ModelScope = z.infer<typeof controllerModelScopeSchema>;
type Budget = z.infer<typeof modelBudgetSchema>;
type Binding = { scope: ModelScope; nonceSha256: string; create: boolean };

/** The row that holds this purpose's model budget, locked for the first allocation. */
const budgetQueries = (scope: ModelScope) => {
  if (scope.purpose === 'analysis') {
    return {
      select: sql`SELECT model_budget FROM malm.analyses WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid
          AND id=${scope.request_id}::uuid AND status='preparing' AND cancel_requested_at IS NULL AND input_sha256 IS NOT NULL FOR UPDATE`,
      update: (next: Budget) =>
        sql`UPDATE malm.analyses SET model_budget=${toJsonValue(next)}::jsonb
        WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND id=${scope.request_id}::uuid`,
    };
  }
  if (scope.purpose === 'judge') {
    return {
      select: sql`SELECT model_budget FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt} AND state='queued' FOR UPDATE`,
      update: (next: Budget) =>
        sql`UPDATE malm.trial_actions SET model_budget=${toJsonValue(next)}::jsonb WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${scope.trial_id}`,
    };
  }
  return {
    select: sql`SELECT model_budget FROM malm.attempts WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt} AND NOT may_have_started AND released_at IS NULL FOR UPDATE`,
    update: (next: Budget) =>
      sql`UPDATE malm.attempts SET model_budget=${toJsonValue(next)}::jsonb WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
  };
};

const bind = async (client: Transaction, { scope, nonceSha256, create }: Binding) => {
  const found = await client.execute(
    sql`SELECT scope FROM malm.model_grants WHERE nonce_sha256=${nonceSha256}`,
  );
  if (found.rows.length) {
    const original = controllerModelGrantRowSchema.parse(found.rows[0]).scope;
    if (canonicalJson(toJsonValue(original)).hash !== canonicalJson(toJsonValue(scope)).hash) {
      throw new Error('Model nonce belongs to another immutable allocation.');
    }
    return;
  }
  if (!create) {
    throw new ApiError(
      409,
      'MODEL_GRANT_RESTORE_UNCERTAIN',
      'Retain the original model allocation; its binding is missing.',
    );
  }
  const queries = budgetQueries(scope);
  const budget = modelBudgetSchema.parse(
    (await client.execute(queries.select)).rows[0]?.['model_budget'],
  );
  if (budget.allocation || budget.in_flight) {
    throw new Error('Existing model allowance cannot be allocated again.');
  }
  const next = { ...budget, allocation: { id: randomUUID(), state: 'pending' as const } };
  await client.execute(queries.update(next));
  await client.execute(
    sql`INSERT INTO malm.model_grants(nonce_sha256,org_id,execution_id,scope,expires_at) VALUES(${nonceSha256},${scope.org_id}::uuid,${scope.execution_id}::uuid,${toJsonValue(scope)}::jsonb,clock_timestamp()+interval '24 hours')`,
  );
};

const bindAnalysis = async (pool: Database, binding: Binding) => {
  const { scope, create } = binding;
  const result = await pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    return client.execute(sql`SELECT e.evaluation_id FROM malm.analyses a
        JOIN malm.executions e ON e.org_id=a.org_id AND e.id=a.execution_id
        WHERE a.org_id=${scope.org_id}::uuid AND a.execution_id=${scope.execution_id}::uuid AND a.id=${scope.request_id}::uuid`);
  });
  const evaluation = result.rows[0]?.['evaluation_id'];
  if (typeof evaluation !== 'string' || scope.controller_epoch !== 1) {
    throw new Error('Analysis model allocation is unavailable.');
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
      if (
        (create && (row.cancel_requested_at || row.status !== 'preparing')) ||
        !row.anchor ||
        row.anchor.trial_id !== scope.trial_id ||
        row.anchor.attempt !== scope.attempt
      ) {
        throw new Error('The analysis model allocation differs from its frozen source.');
      }
      await bind(client, binding);
    },
  );
};

const bindReview = async (pool: Database, binding: Binding) => {
  const { scope, create } = binding;
  const result = await pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    return client.execute(
      sql`SELECT evaluation_id FROM malm.executions WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
  });
  const evaluation = result.rows[0]?.['evaluation_id'];
  if (typeof evaluation !== 'string') {
    throw new Error('Model execution is unavailable.');
  }
  return withSavedControllerAction(
    pool,
    {
      scope: {
        org_id: scope.org_id,
        evaluation_id: evaluation,
        execution_id: scope.execution_id,
        request_id: scope.request_id,
        controller_id: scope.controller_id,
        action_revision: scope.controller_epoch,
      },
      trial: scope.trial_id,
    },
    async ({ client, row, action, eligible, owner }) => {
      const matches =
        owner.source === 'action'
          ? row.work_request.action === 'judge'
          : owner.trial_id === scope.trial_id && action.automatic_trial_id === scope.trial_id;
      if ((create && !eligible) || !matches) {
        throw new Error('Reviewer model allocation is unavailable.');
      }
      await bind(client, binding);
    },
  );
};

const bindTask = (pool: Database, binding: Binding) => {
  const { scope, create } = binding;
  return withControllerAttempt(
    pool,
    {
      org_id: scope.org_id,
      execution_id: scope.execution_id,
      request_id: scope.request_id,
      trial_id: scope.trial_id,
      attempt: scope.attempt,
      controller_id: scope.controller_id,
      controller_epoch: scope.controller_epoch,
    },
    async (client, _row, eligible) => {
      if (create && !eligible) {
        throw new Error('Task model allocation is unavailable.');
      }
      if (!(await controllerCredentialsLive(client, scope, scope.credential_policy ?? []))) {
        throw new ApiError(
          409,
          'ATTEMPT_NOT_STARTABLE',
          'An original target credential is unavailable or overlaps an observer Connection. Restore approved access using a separate Connection.',
        );
      }
      await bind(client, binding);
    },
  );
};

/** Persist an allowance and nonce binding once; missing restored bindings cannot mint replacements. */
export const bindControllerModelGrant = async (
  pool: Database,
  input: { scope: ModelScope; nonceSha256: string; create: boolean },
) => {
  const binding = { ...input, scope: controllerModelScopeSchema.parse(input.scope) };
  if (!/^[a-f0-9]{64}$/u.test(binding.nonceSha256)) {
    throw new Error('Invalid model nonce digest.');
  }
  if (binding.scope.purpose === 'analysis') {
    return bindAnalysis(pool, binding);
  }
  if (binding.scope.purpose === 'judge') {
    return bindReview(pool, binding);
  }
  return bindTask(pool, binding);
};
