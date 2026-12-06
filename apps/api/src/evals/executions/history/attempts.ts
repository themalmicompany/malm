import { attempts } from '../../database/tables/attempts.ts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { ApiError } from '@malm/contracts';
import { trialAttemptHistorySchema } from '@malm/eval-contracts';
import type { trialHistoryScopeSchema } from './attempts.schema.ts';
import { trialAttemptRowSchema } from './attempts.schema.ts';

import type { Organization } from '@malm/contracts';
import type { Transaction } from '../../../database/connection.ts';
import type { z } from 'zod';

export const readTrialAttempt = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  trial: string,
  attempt: number,
) => {
  const scope = [org, evaluation, execution, trial, attempt];
  const result = await client.execute(sql`SELECT
      a.attempt, a.request_id, a.status, a.created_at, a.updated_at, a.released_at, a.checkpoint
    FROM malm.attempts a
    JOIN malm.executions e ON e.org_id=a.org_id AND e.id=a.execution_id
    WHERE e.org_id=${scope[0]} AND e.evaluation_id=${scope[1]} AND e.id=${scope[2]}
      AND a.trial_id=${scope[3]} AND a.attempt=${scope[4]}`);
  if (!result.rows.length) {
    throw new ApiError(404, 'NOT_FOUND', 'Trial attempt not found.');
  }
  return trialAttemptRowSchema.parse(result.rows[0]);
};

export const listTrialAttempts = async (
  client: Transaction,
  org: Organization,
  context: { params: z.infer<typeof trialHistoryScopeSchema>; limit: number; cursor: number },
) => {
  const { params, limit, cursor } = context;

  const scope = [org.id, params.evaluationId, params.executionId, params.trialId];
  const found = await client.execute(sql`SELECT 1 FROM malm.executions e
           WHERE e.org_id=${scope[0]} AND e.evaluation_id=${scope[1]} AND e.id=${scope[2]}
             AND EXISTS(SELECT 1 FROM malm.attempts t WHERE t.org_id=${scope[0]} AND t.execution_id=e.id AND t.trial_id=${scope[3]})`);
  if (!found.rows.length) {
    throw new ApiError(404, 'NOT_FOUND', 'Trial not found.');
  }
  const result = await client
    .select({
      attempt: attempts.attempt,
      request_id: attempts.request_id,
      status: attempts.status,
      created_at: attempts.created_at,
      updated_at: attempts.updated_at,
      released_at: attempts.released_at,
      checkpoint: attempts.checkpoint,
    })
    .from(attempts)
    .where(
      and(
        eq(attempts.org_id, org.id),
        eq(attempts.execution_id, params.executionId),
        eq(attempts.trial_id, params.trialId),
        gt(attempts.attempt, cursor),
      ),
    )
    .orderBy(attempts.attempt)
    .limit(limit + 1);
  const items = result.slice(0, limit).map((row) => trialAttemptRowSchema.parse(row));
  return trialAttemptHistorySchema.parse({
    org_id: org.id,
    evaluation_id: params.evaluationId,
    execution_id: params.executionId,
    trial_id: params.trialId,
    items,
    next_cursor: result.length > limit ? (items.at(-1)?.attempt ?? null) : null,
  });
};
