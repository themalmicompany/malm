import { attempts } from '../database/tables/index.ts';
import { and, eq, sql } from 'drizzle-orm';
import { toJsonValue } from '@malm/contracts';
import { v4 as randomUUID } from 'uuid';
import type { Database, Transaction } from '../../database/connection.ts';
import type { Redis } from 'ioredis';
import type { z } from 'zod';
import type {
  authorizedModelScopeSchema as modelScopeSchema,
  modelGrantSchema,
  modelBudgetSchema,
} from './gateway.schema.ts';
import { modelRedisStoredBudgetSchema, redisReservationSchema } from './gateway.schema.ts';
import { modelGrantLifetimeSeconds } from './grant.ts';
import { ModelError } from './limits.ts';
import { withModelAttempt } from './ownership.ts';
import { requireModelRedis } from './redis.ts';
import { withControllerModelAttempt } from './controller.ts';
/** Update this action's allowance without replacing the task or another review allocation. */
export const saveModelBudget = (
  client: Transaction,
  scope: z.infer<typeof modelScopeSchema>,
  budget: z.infer<typeof modelBudgetSchema>,
) => {
  if (!('runtime' in scope)) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  if (scope.purpose === 'analysis') {
    return client.execute(sql`UPDATE malm.analyses SET model_budget=${toJsonValue(budget)}::jsonb
      WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND id=${scope.request_id}`);
  }
  if (scope.purpose === 'judge') {
    return client.execute(
      sql`UPDATE malm.trial_actions SET model_budget=${toJsonValue(budget)}::jsonb WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND request_id=${scope.request_id} AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
    );
  }
  return client
    .update(attempts)
    .set({ model_budget: budget })
    .where(
      and(
        eq(attempts.execution_id, scope.execution_id),
        eq(attempts.trial_id, scope.trial_id),
        eq(attempts.attempt, scope.attempt),
      ),
    );
};
const counterKey = (id: string) => `malm:model:allocation:${id}`;
const assertCounters = async (redis: Redis, id: string) => {
  try {
    const parsed = modelRedisStoredBudgetSchema.safeParse(await redis.hgetall(counterKey(id)));
    if (!parsed.success) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    return {
      calls: Number(parsed.data.calls),
      tokens: Number(parsed.data.tokens),
      redis_run_id: parsed.data.redis_run_id,
      in_flight: parsed.data.in_flight,
      last_request_sha256: parsed.data.last_request_sha256,
    };
  } catch {
    throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
  }
};
type ModelBudget = z.infer<typeof modelBudgetSchema>;
type Requests = NonNullable<NonNullable<ModelBudget['in_flight']>['requests']>;
const blocksNewCalls = (budget: ModelBudget) =>
  budget.in_flight && (!budget.in_flight.requests || budget.in_flight.state === 'uncertain');

export const withRequests = (budget: ModelBudget, requests: Requests): ModelBudget => {
  const rest = { ...budget };
  delete rest.in_flight;
  const entries = Object.entries(requests);
  const first = entries.find(([, state]) => state === 'uncertain') ?? entries[0];
  return first ? { ...rest, in_flight: { id: first[0], state: first[1], requests } } : rest;
};

export const allocateModelBudget = async (
  pool: Database,
  redis: Redis,
  scope: z.infer<typeof modelScopeSchema>,
  expectedRedisEpoch?: string,
) => {
  if ('runtime' in scope && !expectedRedisEpoch) {
    throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
  }
  await requireModelRedis(redis, expectedRedisEpoch);
  const pending = await withModelAttempt(pool, scope, async (client, row) => {
    if ('runtime' in scope && (!row.model_budget.allocation || blocksNewCalls(row.model_budget))) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    const allocation = row.model_budget.allocation ?? { id: randomUUID(), state: 'pending' };
    if (!row.model_budget.allocation) {
      await saveModelBudget(client, scope, { ...row.model_budget, allocation });
    }
    return { ...row, allocation };
  });
  return withModelAttempt(pool, scope, async (client, row) => {
    const allocation = row.model_budget.allocation;
    if ('runtime' in scope && blocksNewCalls(row.model_budget)) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    if (!allocation || allocation.id !== pending.allocation.id) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    const epoch = await requireModelRedis(
      redis,
      allocation.state === 'active' ? allocation.redis_run_id : expectedRedisEpoch,
    );
    if (allocation.state === 'active' && !allocation.redis_run_id) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    if (allocation.state === 'pending') {
      try {
        await redis.eval(
          "if redis.call('EXISTS',KEYS[1])==0 then redis.call('HSET',KEYS[1],'calls',ARGV[1],'tokens',ARGV[2],'redis_run_id',ARGV[3]) end return 1",
          1,
          counterKey(allocation.id),
          row.model_budget.calls,
          row.model_budget.tokens,
          epoch,
        );
      } catch {
        throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
      }
    }
    await requireModelRedis(redis, epoch);
    const counters = await assertCounters(redis, allocation.id);
    if ('runtime' in scope && counters.in_flight) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    if (
      'runtime' in scope &&
      counters.last_request_sha256 !== row.model_budget.last_request_sha256
    ) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    if (counters.redis_run_id !== epoch) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    if (counters.calls > row.model_budget.calls || counters.tokens > row.model_budget.tokens) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    if (allocation.state === 'pending') {
      await saveModelBudget(client, scope, {
        ...row.model_budget,
        allocation: { ...allocation, state: 'active', redis_run_id: epoch },
      });
    }
    return {
      org_id: row.org_id,
      action_revision: row.action_revision,
      allocation_id: allocation.id,
      redis_run_id: epoch,
      calls: row.model_budget.calls,
      tokens: row.model_budget.tokens,
    };
  });
};
export const reserveModelCall = async (
  pool: Database,
  redis: Redis,
  claims: z.infer<typeof modelGrantSchema>,
  requestSha256?: string,
) => {
  await requireModelRedis(redis, claims.redis_run_id);
  return withModelAttempt(pool, claims, async (client, row) => {
    const requestId = 'runtime' in claims ? randomUUID() : null;
    if (requestId && (!requestSha256 || !/^[a-f0-9]{64}$/u.test(requestSha256))) {
      throw new ModelError('MODEL_SCOPE_INVALID');
    }
    if (requestId && row.model_budget.last_request_sha256 === requestSha256) {
      throw new ModelError('MODEL_SCOPE_INVALID');
    }
    if (requestId && blocksNewCalls(row.model_budget)) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    if (
      row.org_id !== claims.org_id ||
      row.action_revision !== claims.action_revision ||
      row.model_budget.allocation?.id !== claims.allocation_id ||
      row.model_budget.allocation.state !== 'active' ||
      row.model_budget.calls !== claims.calls ||
      row.model_budget.tokens !== claims.tokens
    ) {
      throw new ModelError('MODEL_SCOPE_INVALID');
    }
    if (row.model_budget.allocation.redis_run_id !== claims.redis_run_id) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    await requireModelRedis(redis, claims.redis_run_id);
    try {
      const reserved = redisReservationSchema.parse(
        await redis.eval(
          `if redis.call('HGET',KEYS[1],'redis_run_id')~=ARGV[3] or not string.find(redis.call('INFO','server'),'run_id:'..ARGV[3],1,true) then return -1 end; local c=redis.call('HGET',KEYS[1],'calls'); local t=redis.call('HGET',KEYS[1],'tokens');
      if not c or not t or not tonumber(c) or not tonumber(t) then return -1 end
      c=tonumber(c); t=tonumber(t); if c>tonumber(ARGV[1]) or t>tonumber(ARGV[2]) or c<0 or t<0 then return -1 end
      if ARGV[4]~='' and redis.call('HEXISTS',KEYS[1],'in_flight')==1 then return -1 end
      if ARGV[4]~='' and ((redis.call('HGET',KEYS[1],'last_request_sha256') or '')~=ARGV[6] or redis.call('HGET',KEYS[1],'last_request_sha256')==ARGV[5]) then return -1 end
      if ARGV[4]~='' and redis.call('HEXISTS',KEYS[1],'seen:'..ARGV[5])==1 then return -1 end
      if ARGV[4]~='' then redis.call('HSET',KEYS[1],'last_request_sha256',ARGV[5],'seen:'..ARGV[5],'1') end; return 1`,
          1,
          counterKey(claims.allocation_id),
          claims.calls,
          claims.tokens,
          claims.redis_run_id,
          requestId ?? '',
          requestSha256 ?? '',
          row.model_budget.last_request_sha256 ?? '',
        ),
      );
      if (reserved !== 1) {
        throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
      }
    } catch (error) {
      if (error instanceof ModelError) {
        throw error;
      }
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    if (requestId) {
      await saveModelBudget(
        client,
        claims,
        withRequests(
          { ...row.model_budget, last_request_sha256: requestSha256 },
          { ...row.model_budget.in_flight?.requests, [requestId]: 'reserved' },
        ),
      );
    }
    return requestId ?? undefined;
  });
};

/** Dispatch is durable before HTTP; unknown requests retain their spent reservation. */
export const dispatchControllerModelCall = async (
  pool: Database,
  redis: Redis,
  claims: z.infer<typeof modelGrantSchema>,
  requestId: string,
) => {
  if (!('runtime' in claims)) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  await withControllerModelAttempt(pool, claims, async (client, row) => {
    const counters = await assertCounters(redis, claims.allocation_id);
    await requireModelRedis(redis, claims.redis_run_id);
    const requests = row.model_budget.in_flight?.requests;
    if (
      row.model_budget.allocation?.id !== claims.allocation_id ||
      blocksNewCalls(row.model_budget) ||
      requests?.[requestId] !== 'reserved' ||
      counters.redis_run_id !== claims.redis_run_id ||
      counters.in_flight ||
      counters.last_request_sha256 !== row.model_budget.last_request_sha256
    ) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    await saveModelBudget(
      client,
      claims,
      withRequests(row.model_budget, { ...requests, [requestId]: 'dispatched' }),
    );
  });
};

/** Settlement may close a cancelled historical allowance, but never authorizes a new call. */
export const settleControllerModelCall = async (
  pool: Database,
  redis: Redis,
  claims: z.infer<typeof modelGrantSchema>,
  requestId: string,
  complete: boolean,
) => {
  if (!('runtime' in claims)) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  await withControllerModelAttempt(
    pool,
    claims,
    async (client, row) => {
      const requests = row.model_budget.in_flight?.requests;
      const state = requests?.[requestId];
      if (row.model_budget.allocation?.id !== claims.allocation_id || !requests || !state) {
        throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
      }
      if (complete) {
        if (state !== 'dispatched') {
          throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
        }
        await requireModelRedis(redis, claims.redis_run_id);
        const counters = await assertCounters(redis, claims.allocation_id);
        if (
          counters.redis_run_id !== claims.redis_run_id ||
          counters.in_flight ||
          counters.last_request_sha256 !== row.model_budget.last_request_sha256
        ) {
          throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
        }
        const remaining = Object.fromEntries(
          Object.entries(requests).filter(([id]) => id !== requestId),
        );
        await saveModelBudget(client, claims, withRequests(row.model_budget, remaining));
        return;
      }
      await saveModelBudget(
        client,
        claims,
        withRequests(row.model_budget, { ...requests, [requestId]: 'uncertain' }),
      );
    },
    true,
  );
};

/** Retain active counters; only terminal, durably released allocations can be removed. */
export const createModelBudgetCleanup = (pool: Database, redis: Redis) => {
  let cursor = '0';
  let pending: string[] = [];
  return async () => {
    if (!pending.length) {
      const page = await redis.scan(cursor, 'MATCH', 'malm:model:allocation:*', 'COUNT', 100);
      cursor = page[0];
      pending = page[1];
    }
    // SCAN COUNT is a hint; drain one returned page in bounded batches before scanning again.
    const keys = pending.slice(0, 100);
    const ids = keys
      .map((key) => key.slice('malm:model:allocation:'.length))
      .filter((id) => /^[a-f0-9-]{36}$/u.test(id));
    if (ids.length) {
      const rows =
        await pool.execute(sql`SELECT candidate.id FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) AS candidate(id)
          WHERE EXISTS(SELECT 1 FROM malm.attempts a WHERE a.model_budget->'allocation'->>'id'=candidate.id
            AND a.controller_id IS NOT NULL AND a.released_at<clock_timestamp()-${modelGrantLifetimeSeconds} * interval '1 second'
            AND a.retention_state='released' AND COALESCE(a.capture->>'release_receipt_pending','false')='false'
            AND NOT a.model_budget ? 'in_flight')
          OR EXISTS(SELECT 1 FROM malm.trial_actions s WHERE s.model_budget->'allocation'->>'id'=candidate.id
            AND s.state IN ('verified','failed','cancelled') AND s.reviewer->'release_proof'<>'null'::jsonb
            AND (s.reviewer->'release_proof'->>'observed_at')::timestamptz<clock_timestamp()-${modelGrantLifetimeSeconds} * interval '1 second'
            AND NOT s.model_budget ? 'in_flight')
          OR EXISTS(SELECT 1 FROM malm.analyses s WHERE s.model_budget->'allocation'->>'id'=candidate.id
            AND s.released_at<clock_timestamp()-${modelGrantLifetimeSeconds} * interval '1 second'
            AND s.status IN ('completed','error','cancelled') AND NOT s.model_budget ? 'in_flight')`);
      const removable = rows.rows
        .map((row) => row['id'])
        .filter((id): id is string => typeof id === 'string' && ids.includes(id));
      if (removable.length) {
        await redis.unlink(...removable.map(counterKey));
      }
    }
    pending.splice(0, keys.length);
  };
};
