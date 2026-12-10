import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import {
  type controllerActionClaimSchema,
  controllerExecutionActionSchema,
  executionResourcesSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { scopeControllerConnections } from '../credential-gates.ts';
import { executionBudgetFull } from '../execution-budget.ts';
import { lockControllerActionWork } from './ownership.ts';
import { automaticJudgeCandidateSchema } from './saved.schema.ts';
import type { controllerActionWorkRowSchema } from './actions.schema.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Action = z.infer<typeof controllerExecutionActionSchema>;
type Work = z.infer<typeof controllerActionWorkRowSchema>;
/** The saved action a call is for; `trial` narrows it to one automatic review. */
export type SavedActionTarget = { scope: Scope; trial?: string | undefined };
/** A target that names exactly one automatic review. */
export type SavedReviewTarget = { scope: Scope; trial: string };
/** What a saved action callback holds under the action lock. */
export type SavedActionHold = {
  client: Transaction;
  row: Work;
  action: Action;
  eligible: boolean;
  owner: SavedActionOwner;
};
const lease = () => new Date(Date.now() + 120000).toISOString();
const stale = () =>
  new ApiError(409, 'EXECUTION_OWNERSHIP_STALE', 'Preserve the original judge allocation.');

export const automaticJudgeResources = executionResourcesSchema.parse({
  concurrency: 1,
  cpu_millis: 2500,
  memory_mib: 2816,
  disk_mib: 256,
  pids: 256,
  timeout_seconds: 0,
});

/** The one persisted location of an automatic review's action: its own saved row. */
export type SavedActionOwner =
  { source: 'review'; trial_id: string; action: Action } | { source: 'action'; action: Action };

/** One authoritative owner rule; `trial` narrows automatic reviews to their own action. */
export const savedActionOwner = (row: Work, trial?: string): SavedActionOwner | null => {
  if (['execute', 'rerun'].includes(row.work_request.action)) {
    // Sibling reviews share the scope, so automatic work without a trial has no single owner.
    if (!trial) {
      return null;
    }
    const review = row.automatic_review_owner;
    if (review?.trial_id === trial) {
      return { source: 'review', trial_id: review.trial_id, action: review.action };
    }
    return null;
  }
  return row.controller_action ? { source: 'action', action: row.controller_action } : null;
};

/** Write a recovered or updated automatic action back to the exact form that owns it. */
export const persistSavedAction = (
  client: Transaction,
  scope: Scope,
  {
    owner,
    action,
    firstClaim = false,
  }: {
    owner: Exclude<SavedActionOwner, { source: 'action' }>;
    action: Action | null;
    firstClaim?: boolean;
  },
) => {
  const timing = firstClaim ? sql`,claimed_at=COALESCE(claimed_at,clock_timestamp())` : sql``;
  return client.execute(sql`UPDATE malm.trial_actions SET automatic_action=${action ? toJsonValue(action) : null}::jsonb${timing}
    WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${owner.trial_id}`);
};

export const pendingAutomaticJudges = async (
  pool: Database,
  controllerId: string,
  excluded: { executions: string[]; reviews: string[] } = { executions: [], reviews: [] },
) => {
  const { executions: excludedExecutions, reviews: excludedReviews } = excluded;
  const candidates = await pool.execute(sql`SELECT * FROM malm.pending_controller_reviews(
    ${controllerId}::uuid, ${sql.param(excludedExecutions)}::uuid[], ${sql.param(excludedReviews)}::text[], 32)`);
  const rows = await Promise.all(
    candidates.rows.map(async (candidate) => {
      const orgId = String(candidate['org_id']);
      const executionId = String(candidate['execution_id']);
      return pool.transaction(async (client) => {
        await scopeControllerConnections(client, orgId);
        return client.execute(sql`SELECT e.org_id,e.evaluation_id,e.id AS execution_id,
        t.request_id,(r.request->>'action_revision')::int AS action_revision,
        ${controllerId}::uuid AS controller_id,t.trial_id,
        t.automatic_action IS NOT NULL AS recovering
        FROM malm.trial_actions t JOIN malm.executions e ON e.org_id=t.org_id AND e.id=t.execution_id
        JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=t.request_id
        JOIN malm.attempts a ON a.org_id=t.org_id AND a.execution_id=t.execution_id
          AND a.trial_id=t.trial_id AND a.attempt=t.attempt AND a.request_id=t.request_id
        WHERE e.org_id=${orgId}::uuid AND e.id=${executionId}::uuid AND a.controller_id=${controllerId}::uuid
          AND e.id <> ALL(${sql.param(excludedExecutions)}::uuid[])
          AND (e.id::text||':'||t.trial_id) <> ALL(${sql.param(excludedReviews)}::text[])
          AND a.released_at IS NOT NULL AND t.native_checkpoint=a.checkpoint
          AND r.id=e.current_request_id AND r.kind IN ('submit','rerun')
          AND (t.automatic_action IS NOT NULL OR t.state='queued')
        ORDER BY recovering DESC,t.created_at,t.execution_id,t.trial_id LIMIT 32`);
      });
    }),
  );
  return automaticJudgeCandidateSchema
    .array()
    .parse(rows.flatMap((result) => result.rows).slice(0, 32));
};

/** Only execute and rerun work outside a report can be reviewed, and only by its own review row. */
const claimBlocked = (
  row: Work,
  owner: SavedActionOwner | null,
  { scope, trial }: SavedReviewTarget,
) =>
  !['execute', 'rerun'].includes(row.work_request.action) ||
  row.controller_action?.phase === 'report' ||
  (row.automatic_review_owner &&
    (!owner ||
      owner.source === 'action' ||
      owner.trial_id !== trial ||
      owner.action.scope.controller_id !== scope.controller_id));

/** A first claim needs a stopped or admitted review whose released attempt is still queued. */
const firstClaimAllowed = async (
  client: Transaction,
  row: Work,
  { scope, trial, admitting }: { scope: Scope; trial: string; admitting: boolean },
) => {
  if (!row.cancelled && row.organization_live && !admitting) {
    return false;
  }
  const selected = await client.execute(sql`SELECT 1 FROM malm.trial_actions t JOIN malm.attempts a
      ON a.org_id=t.org_id AND a.execution_id=t.execution_id AND a.trial_id=t.trial_id AND a.attempt=t.attempt
      WHERE t.org_id=${scope.org_id}::uuid AND t.execution_id=${scope.execution_id}::uuid AND t.request_id=${scope.request_id}::uuid
        AND t.trial_id=${trial} AND t.state='queued'
        AND a.controller_id=${scope.controller_id}::uuid AND a.request_id=t.request_id AND a.released_at IS NOT NULL
        AND t.native_checkpoint=a.checkpoint`);
  // A review waits unclaimed for a free slot, so waiting spends none of its attempts.
  // A cancelled execution drains its reviews regardless.
  return selected.rows.length > 0 && (row.cancelled || !(await executionBudgetFull(client, scope)));
};

const claimedReviewAction = (
  previous: Action | undefined,
  { scope, trial }: SavedReviewTarget,
  artifact: string,
) =>
  controllerExecutionActionSchema.parse(
    previous
      ? { ...previous, state: 'unknown', saved: { active: false } }
      : {
          protocol: 'controller_execution_action_v1',
          phase: 'saved',
          state: 'claimed',
          scope,
          automatic_trial_id: trial,
          artifact_sha256: artifact,
          resources: automaticJudgeResources,
          saved: { active: false },
          lease_expires_at: lease(),
        },
  );

export const claimAutomaticJudge = (
  pool: Database,
  target: SavedReviewTarget,
  { artifact, admitting }: { artifact: string; admitting: boolean },
) =>
  pool.transaction(async (client) => {
    const { scope, trial } = target;
    await scopeControllerConnections(client, scope.org_id);
    const row = await lockControllerActionWork(client, scope, trial);
    const owner = savedActionOwner(row, trial);
    if (claimBlocked(row, owner, target)) {
      return null;
    }
    const review = owner?.source === 'review' ? owner : undefined;
    if (!review && !(await firstClaimAllowed(client, row, { scope, trial, admitting }))) {
      return null;
    }
    const action = claimedReviewAction(review?.action, target, artifact);
    await persistSavedAction(client, scope, {
      owner: review ?? { source: 'review', trial_id: trial, action },
      action,
      firstClaim: !review,
    });
    return action;
  });

/** Automatic judges lock their own action while sharing the same immutable execution request. */
export const withSavedControllerAction = <T>(
  pool: Database,
  { scope, trial }: SavedActionTarget,
  work: (hold: SavedActionHold) => Promise<T>,
) =>
  pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    const row = await lockControllerActionWork(client, scope, trial);
    const owner = savedActionOwner(row, trial);
    if (
      !owner ||
      owner.action.phase !== 'saved' ||
      canonicalJson(toJsonValue(owner.action.scope)).hash !== canonicalJson(toJsonValue(scope)).hash
    ) {
      throw stale();
    }
    const eligible =
      row.organization_live &&
      !row.cancelled &&
      owner.action.state !== 'unknown' &&
      owner.action.state !== 'finished' &&
      Date.parse(owner.action.lease_expires_at) > Date.now();
    return work({ client, row, action: owner.action, eligible, owner });
  });

export const renewAutomaticJudge = (pool: Database, scope: Scope, trial?: string) =>
  withSavedControllerAction(
    pool,
    { scope, trial },
    async ({ client, row, action, eligible, owner }) => {
      if (action.automatic_trial_id && action.state === 'unknown') {
        return row.organization_live && !row.cancelled;
      }
      if (!action.automatic_trial_id || !eligible || owner.source === 'action') {
        return false;
      }
      await persistSavedAction(client, scope, {
        owner,
        action: { ...action, lease_expires_at: lease() },
      });
      return true;
    },
  );

export const markAutomaticJudgeUncertain = (pool: Database, scope: Scope, trial?: string) =>
  withSavedControllerAction(pool, { scope, trial }, async ({ client, action, owner }) => {
    if (action.automatic_trial_id && action.state !== 'unknown' && owner.source !== 'action') {
      await persistSavedAction(client, scope, {
        owner,
        action: { ...action, state: 'unknown', saved: { active: false } },
      });
    }
  });
