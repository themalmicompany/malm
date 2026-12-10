import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { ApiError, sameJson, toJsonValue } from '@malm/contracts';
import {
  type controllerActionClaimSchema,
  controllerExecutionActionSchema,
  controllerSavedIdentity,
  controllerSavedStopSchema,
  trialForId,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { lockControllerActionWork } from './ownership.ts';
import {
  persistSavedAction,
  withSavedControllerAction,
  type SavedActionHold,
  type SavedActionTarget,
} from './automatic-judge.ts';
import { controllerSavedWorkSchema, controllerSavedCandidateSchema } from './saved.schema.ts';
import { scopeControllerConnections } from '../credential-gates.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Action = z.infer<typeof controllerExecutionActionSchema>;
type StopProof = z.infer<typeof controllerSavedStopSchema>;
export const staleSavedAction = () =>
  new ApiError(
    409,
    'EXECUTION_OWNERSHIP_STALE',
    'Preserve the original saved action and its allocated revisions.',
  );

const savedStop = (action: Action, proof: StopProof) => {
  const stopped = controllerSavedStopSchema.parse(proof);
  const { unit } = controllerSavedIdentity(action);
  const hostGroup = 'group' in stopped.host ? stopped.host.group : undefined;
  if (
    !sameJson(stopped.scope, action.scope) ||
    stopped.host.unit !== unit ||
    (hostGroup !== undefined && hostGroup !== `/system.slice/${unit}.service`) ||
    Math.abs(Date.now() - Date.parse(stopped.host.observed_at)) > 60000
  ) {
    throw staleSavedAction();
  }
  return stopped;
};

const resumable = ({ row, action }: SavedActionHold) =>
  action.phase === 'saved' && action.state === 'unknown' && !row.cancelled && row.organization_live;

/** Only never-granted revisions can continue after all original children have closed. */
export const resumeControllerSavedAction = (
  pool: Database,
  target: SavedActionTarget,
  proof: StopProof,
) =>
  withSavedControllerAction(pool, target, async (hold) => {
    const { client, action, owner } = hold;
    const { scope } = target;
    const stopped = savedStop(action, proof);
    if (!resumable(hold)) {
      return;
    }
    const automaticTrial = action.automatic_trial_id ?? null;
    const held = await client.execute(
      sql`SELECT 1 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND (${automaticTrial}::text IS NULL OR trial_id=${automaticTrial}) AND state IN ('requested','unknown') LIMIT 1`,
    );
    if (held.rows.length) {
      throw staleSavedAction();
    }
    const next = {
      ...action,
      state: 'requested' as const,
      stop_proof: stopped,
      saved: { active: false },
      lease_expires_at: new Date(Date.now() + 120000).toISOString(),
    };
    if (action.automatic_trial_id && owner.source !== 'action') {
      await persistSavedAction(client, scope, { owner, action: next });
      return;
    }
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    await client.execute(
      sql`UPDATE malm.executions SET status='running',updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
  });

export const pendingControllerSavedActions = async (pool: Database, controllerId: string) => {
  const candidates = await pool.execute(
    sql`SELECT * FROM malm.pending_controller_saved_actions(32)`,
  );
  const rows = await Promise.all(
    candidates.rows.map(async (candidate) => {
      const orgId = String(candidate['org_id']);
      const executionId = String(candidate['execution_id']);
      return pool.transaction(async (client) => {
        await scopeControllerConnections(client, orgId);
        return client.execute(sql`SELECT e.org_id,e.evaluation_id,e.id AS execution_id,r.id AS request_id,
        ${controllerId}::uuid AS controller_id,(r.request->>'action_revision')::int AS action_revision,
        CASE WHEN r.request->>'action'='judge' THEN r.resources||jsonb_build_object('concurrency',
          LEAST((e.config->'settings'->>'concurrency')::bigint,jsonb_array_length(r.request->'grading_revisions')))
          ELSE r.resources END AS resources
        FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
        JOIN malm.organizations o ON o.id=e.org_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
        WHERE e.org_id=${orgId}::uuid AND e.id=${executionId}::uuid
          AND (s.action IS NULL OR s.action->'scope'->>'request_id'<>r.id::text)
          AND r.kind IN ('grade','review','render') AND e.status IN ('queued','stopping')
          AND (o.status='active' OR e.cancel_requested_at IS NOT NULL)`);
      });
    }),
  );
  return controllerSavedCandidateSchema.array().parse(rows.flatMap((result) => result.rows));
};

export const claimControllerSavedAction = (
  pool: Database,
  scope: Scope,
  { artifact, concurrency = 1 }: { artifact: string; concurrency?: number },
) =>
  pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    const row = await lockControllerActionWork(client, scope);
    if (
      row.controller_action ||
      !['grade', 'render', 'judge'].includes(row.work_request.action) ||
      (!row.organization_live && !row.cancelled) ||
      !['queued', 'stopping'].includes(row.status)
    ) {
      return null;
    }
    const action = controllerExecutionActionSchema.parse({
      protocol: 'controller_execution_action_v1',
      scope,
      phase: 'saved',
      state: 'claimed',
      artifact_sha256: artifact,
      resources: {
        ...row.resources,
        concurrency:
          row.work_request.action === 'judge'
            ? Math.min(
                concurrency,
                row.config.settings.concurrency,
                row.work_request.grading_revisions.length,
              )
            : 1,
      },
      saved: { active: false },
      lease_expires_at: new Date(Date.now() + 120000).toISOString(),
    });
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(action)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    await client.execute(
      sql`UPDATE malm.executions SET status=CASE WHEN cancel_requested_at IS NOT NULL THEN 'stopping' ELSE 'running' END,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
    return action;
  });

type SavedTrial = z.infer<typeof controllerSavedWorkSchema>;

const unreadableSavedWork = ({ row, action }: SavedActionHold) =>
  action.phase !== 'saved' ||
  !action.saved ||
  (!action.automatic_trial_id && !['grade', 'render', 'judge'].includes(row.work_request.action));

/** An automatic review reads exactly its own trial. */
const automaticReviewWork = (hold: SavedActionHold, scope: Scope, trials: SavedTrial[]) => {
  const { row, action, eligible } = hold;
  const trial = trials.length === 1 ? trials[0] : undefined;
  const selected = trial && trialForId(scope.execution_id, row.config, trial.trial_id);
  if (!selected) {
    throw staleSavedAction();
  }
  const scenario = row.config.scenarios.find((entry) => entry.id === selected.scenario_id);
  return {
    ...row,
    controller_action: action,
    trials,
    eligible,
    // A deterministic-only observation row is graded, never reviewed.
    judging: (scenario?.expectations?.length ?? 0) > 0,
  };
};

/** Grade, render and review requests read exactly the revisions its request froze. */
const requestedRevisionsWork = (
  { row, action, eligible }: SavedActionHold,
  trials: SavedTrial[],
) => {
  const work = row.work_request;
  if (work.action === 'execute' || work.action === 'rerun') {
    throw staleSavedAction();
  }
  const revisions = new Map(
    work.grading_revisions.map((revision) => [revision.trial_id, revision]),
  );
  if (
    trials.length !== work.grading_revisions.length ||
    trials.some((trial) => {
      const revision = revisions.get(trial.trial_id);
      return (
        !revision ||
        revision.attempt !== trial.attempt ||
        revision.grade_id !== trial.grade_id ||
        revision.created_at !== trial.created_at
      );
    })
  ) {
    throw staleSavedAction();
  }
  return { ...row, controller_action: action, trials, eligible, judging: work.action === 'judge' };
};

export const readControllerSavedWork = (pool: Database, scope: Scope, trial?: string) =>
  withSavedControllerAction(pool, { scope, trial }, async (hold) => {
    const { client, action } = hold;
    if (unreadableSavedWork(hold)) {
      throw staleSavedAction();
    }
    const automaticTrial = action.automatic_trial_id ?? null;
    const result =
      await client.execute(sql`SELECT trial_id,attempt AS attempt,grade_id AS grade_id,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,native_checkpoint,baseline_checkpoint,state,request_sha256,checkpoint,outcome,reviewer
    FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid
      AND (${automaticTrial}::text IS NULL OR trial_id=${automaticTrial}) ORDER BY trial_id`);
    const trials = controllerSavedWorkSchema.array().parse(result.rows);
    return action.automatic_trial_id
      ? automaticReviewWork(hold, scope, trials)
      : requestedRevisionsWork(hold, trials);
  });

/** A finished non-automatic action records why it stopped short, if it did. */
const savedFailure = async (client: Transaction, scope: Scope, cancelled: boolean) => {
  const failed = await client.execute(
    sql`SELECT 1 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND state='failed' LIMIT 1`,
  );
  if (cancelled) {
    return 'saved_cancelled' as const;
  }
  return failed.rows.length ? ('saved_failed' as const) : undefined;
};

/**
 * End an exhausted automatic review whose child a failed export retained. The retained pod
 * is operator-owned evidence and can never be proven stopped, so the review is released
 * without a stop proof instead of retrying a stop that always refuses.
 */
export const releaseRetainedAutomaticReview = (pool: Database, target: SavedActionTarget) =>
  withSavedControllerAction(pool, target, async ({ client, action, owner }) => {
    if (!action.automatic_trial_id || owner.source !== 'review') {
      throw staleSavedAction();
    }
    await persistSavedAction(client, target.scope, { owner, action: null });
  });

export const finishControllerSavedAction = (
  pool: Database,
  target: SavedActionTarget,
  proof: StopProof,
) =>
  withSavedControllerAction(pool, target, async ({ client, row, action, owner }) => {
    const { scope } = target;
    const stopped = savedStop(action, proof);
    if (action.phase !== 'saved') {
      throw staleSavedAction();
    }
    const automaticTrial = action.automatic_trial_id ?? null;
    const pending = await client.execute(
      sql`SELECT 1 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid
        AND (${automaticTrial}::text IS NULL OR trial_id=${automaticTrial})
        AND (state IN ('queued','requested','unknown') OR (reviewer->>'placement_requested'='true' AND reviewer->'release_proof'='null'::jsonb)) LIMIT 1`,
    );
    if (pending.rows.length) {
      throw staleSavedAction();
    }
    if (action.automatic_trial_id && owner.source !== 'action') {
      await persistSavedAction(client, scope, { owner, action: null });
      return;
    }
    const failure = await savedFailure(client, scope, row.cancelled);
    const next = controllerExecutionActionSchema.parse({
      ...action,
      state: 'finished',
      saved: { active: false },
      stop_proof: stopped,
      ...(failure ? { failure } : {}),
    });
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    await client.execute(
      sql`UPDATE malm.executions SET status=CASE WHEN cancel_requested_at IS NOT NULL THEN 'stopping' ELSE 'finalizing' END,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
  });
