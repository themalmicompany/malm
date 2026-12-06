import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { ApiError, canonicalJson, sameJson, toJsonValue } from '@malm/contracts';
import {
  controllerActionClaimSchema,
  controllerExecutionActionSchema,
  controllerSavedIdentity,
  controllerSavedTrialHeadSchema,
  controllerSavedStopSchema,
  trialForId,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { lockControllerActionWork } from './ownership.ts';
import {
  persistSavedAction,
  withSavedControllerAction,
  type SavedActionOwner,
} from './automatic-judge.ts';
import { controllerSavedWorkSchema, controllerSavedCandidateSchema } from './saved.schema.ts';
import { scopeControllerConnections } from '../credential-gates.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Action = z.infer<typeof controllerExecutionActionSchema>;
const stale = () =>
  new ApiError(
    409,
    'EXECUTION_OWNERSHIP_STALE',
    'Preserve the original saved action and its allocated revisions.',
  );

const savedStop = (action: Action, proof: z.infer<typeof controllerSavedStopSchema>) => {
  const stopped = controllerSavedStopSchema.parse(proof);
  const { unit } = controllerSavedIdentity(action);
  const hostGroup = 'group' in stopped.host ? stopped.host.group : undefined;
  if (
    !sameJson(stopped.scope, action.scope) ||
    stopped.host.unit !== unit ||
    (hostGroup !== undefined && hostGroup !== `/system.slice/${unit}.service`) ||
    Math.abs(Date.now() - Date.parse(stopped.host.observed_at)) > 60000
  ) {
    throw stale();
  }
  return stopped;
};

/** Only never-granted revisions can continue after all original children have closed. */
export const resumeControllerSavedAction = (
  pool: Database,
  scope: Scope,
  proof: z.infer<typeof controllerSavedStopSchema>,
  trial?: string,
) =>
  withSavedControllerAction(
    pool,
    scope,
    async (client, row, action, _eligible, owner) => {
      const stopped = savedStop(action, proof);
      if (
        action.phase !== 'saved' ||
        action.state !== 'unknown' ||
        row.cancelled ||
        !row.organization_live
      ) {
        return;
      }
      const held = await client.execute(
        sql`SELECT 1 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND (${action.automatic_trial_id ?? null}::text IS NULL OR trial_id=${action.automatic_trial_id ?? null}) AND state IN ('requested','unknown') LIMIT 1`,
      );
      if (held.rows.length) {
        throw stale();
      }
      const next = {
        ...action,
        state: 'requested' as const,
        stop_proof: stopped,
        saved: { active: false },
        lease_expires_at: new Date(Date.now() + 120000).toISOString(),
      };
      if (action.automatic_trial_id && owner.source !== 'action') {
        await persistSavedAction(client, scope, owner, next);
        return;
      }
      await client.execute(
        sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
      );
      await client.execute(
        sql`UPDATE malm.executions SET status='running',updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
      );
    },
    trial,
  );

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
  artifact: string,
  concurrency = 1,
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

export const readControllerSavedWork = (pool: Database, scope: Scope, trial?: string) =>
  withSavedControllerAction(
    pool,
    scope,
    async (client, row, action, eligible) => {
      const work = row.work_request;
      if (
        action.phase !== 'saved' ||
        !action.saved ||
        (!action.automatic_trial_id &&
          work.action !== 'grade' &&
          work.action !== 'render' &&
          work.action !== 'judge')
      ) {
        throw stale();
      }
      const result =
        await client.execute(sql`SELECT trial_id,attempt AS attempt,grade_id AS grade_id,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,native_checkpoint,baseline_checkpoint,state,request_sha256,checkpoint,outcome,reviewer,model_budget
    FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid
      AND (${action.automatic_trial_id ?? null}::text IS NULL OR trial_id=${action.automatic_trial_id ?? null}) ORDER BY trial_id`);
      const trials = controllerSavedWorkSchema.array().parse(result.rows);
      if (action.automatic_trial_id) {
        if (trials.length !== 1) {
          throw stale();
        }
        const trial = trials[0];
        const selected = trial && trialForId(scope.execution_id, row.config, trial.trial_id);
        if (!selected) {
          throw stale();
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
      }
      if (work.action === 'execute' || work.action === 'rerun') {
        throw stale();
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
        throw stale();
      }
      return {
        ...row,
        controller_action: action,
        trials,
        eligible,
        judging: work.action === 'judge',
      };
    },
    trial,
  );

/** Every source read and output attempt is charged before leaving the organization lock. */
const requireTransferShape = (action: Action, bytes: number, operations: number) => {
  if (
    action.phase !== 'saved' ||
    action.state === 'finished' ||
    !action.saved ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    !Number.isSafeInteger(operations) ||
    operations < 1 ||
    operations > 3
  ) {
    throw stale();
  }
};

const chargeSavedTransfer = async (
  client: Transaction,
  scope: Scope,
  action: Action,
  owner: SavedActionOwner,
  bytes: number,
  operations: number,
) => {
  if (action.automatic_trial_id && owner.source !== 'action') {
    await persistSavedAction(client, scope, owner, { ...action, saved: { active: true } });
    await client.execute(
      sql`UPDATE malm.execution_states SET uploaded_bytes=uploaded_bytes+${bytes},upload_operations=upload_operations+${operations},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    return;
  }
  await client.execute(
    sql`UPDATE malm.execution_states SET action=${toJsonValue({ ...action, saved: { active: true } })}::jsonb,uploaded_bytes=uploaded_bytes+${bytes},upload_operations=upload_operations+${operations},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
  );
};

export const grantControllerSavedTransfer = (
  pool: Database,
  scope: Scope,
  trial: string | undefined,
  bytes: number,
  operations: number,
) =>
  withSavedControllerAction(
    pool,
    scope,
    async (client, _row, action, eligible, owner) => {
      requireTransferShape(action, bytes, operations);
      if (
        action.automatic_trial_id &&
        (!eligible || !trial || owner.source === 'action' || owner.trial_id !== trial)
      ) {
        throw stale();
      }
      await chargeSavedTransfer(client, scope, action, owner, bytes, operations);
    },
    trial,
  );

/**
 * A recovered original output is charged only to its own review, under the original request
 * and sealed invocation fingerprints. It grants no launch or model authorization.
 */
export const recoverControllerSavedTransfer = (
  pool: Database,
  scope: Scope,
  trial: string,
  invocation: string,
  bytes: number,
  operations: number,
) =>
  withSavedControllerAction(
    pool,
    scope,
    async (client, _row, action, _eligible, owner) => {
      requireTransferShape(action, bytes, operations);
      if (
        !action.automatic_trial_id ||
        owner.source === 'action' ||
        owner.trial_id !== trial ||
        action.state !== 'unknown' ||
        !action.request_sha256
      ) {
        throw stale();
      }
      const original = await client.execute(
        sql`SELECT request_sha256 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial} FOR UPDATE`,
      );
      if (
        !/^[a-f0-9]{64}$/u.test(invocation) ||
        original.rows[0]?.['request_sha256'] !== invocation
      ) {
        throw stale();
      }
      await chargeSavedTransfer(client, scope, action, owner, bytes, operations);
    },
    trial,
  );

export const grantControllerSavedGrade = (
  pool: Database,
  scope: Scope,
  trial: string,
  fingerprint: string,
) =>
  withSavedControllerAction(
    pool,
    scope,
    async (client, row, action, eligible, owner) => {
      if (
        !/^[a-f0-9]{64}$/u.test(fingerprint) ||
        action.phase !== 'saved' ||
        (action.automatic_trial_id
          ? action.automatic_trial_id !== trial || owner.source === 'action'
          : !['grade', 'judge'].includes(row.work_request.action)) ||
        !eligible
      ) {
        throw stale();
      }
      const selected = await client.execute(
        sql`SELECT state,request_sha256 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial} FOR UPDATE`,
      );
      if (selected.rows[0]?.['state'] !== 'queued') {
        return false;
      }
      const next = {
        ...action,
        state: 'requested' as const,
        request_sha256: canonicalJson(toJsonValue(row.work_request)).hash,
      };
      if (action.automatic_trial_id && owner.source !== 'action') {
        await persistSavedAction(client, scope, owner, next);
      } else {
        await client.execute(
          sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
        );
      }
      await client.execute(
        sql`UPDATE malm.trial_actions SET state='requested',request_sha256=${fingerprint} WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial}`,
      );
      return true;
    },
    trial,
  );

const commitSavedHead = async (
  client: Transaction,
  scope: Scope,
  head: z.infer<typeof controllerSavedTrialHeadSchema>,
) => {
  if (!sameJson(controllerActionClaimSchema.strip().parse(head), scope)) {
    throw stale();
  }
  const existing = await client.execute(
    sql`SELECT outcome FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${head.trial_id} AND attempt=${head.attempt} AND native_checkpoint->>'sha256'=${head.source_sha256} FOR UPDATE`,
  );
  if (!existing.rows.length) {
    throw stale();
  }
  const prior = existing.rows[0]?.['outcome'];
  if (prior) {
    if (!sameJson(controllerSavedTrialHeadSchema.parse(prior), head)) {
      throw stale();
    }
    return;
  }
  const updated = await client.execute(
    sql`UPDATE malm.trial_actions SET state='verified',checkpoint=${toJsonValue(head.checkpoint)}::jsonb,outcome=${toJsonValue(head)}::jsonb,committed_at=COALESCE(committed_at,clock_timestamp()) WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${head.trial_id} AND state IN ('requested','unknown') RETURNING trial_id`,
  );
  if (!updated.rows.length) {
    throw stale();
  }
};

export const commitControllerSavedGrade = (
  pool: Database,
  scope: Scope,
  input: z.infer<typeof controllerSavedTrialHeadSchema>,
) =>
  withSavedControllerAction(
    pool,
    scope,
    async (client, _row, action, eligible, owner) => {
      const head = controllerSavedTrialHeadSchema.parse(input);
      if (
        (action.automatic_trial_id &&
          (action.automatic_trial_id !== head.trial_id ||
            owner.source === 'action' ||
            !eligible)) ||
        !sameJson(controllerActionClaimSchema.strip().parse(head), scope)
      ) {
        throw stale();
      }
      await commitSavedHead(client, scope, head);
    },
    input.trial_id,
  );

/**
 * A recovered verified receipt is committed only to its own review, under the original request
 * and sealed invocation fingerprints. It grants no launch or model authorization.
 */
export const recoverControllerSavedGrade = (
  pool: Database,
  scope: Scope,
  input: z.infer<typeof controllerSavedTrialHeadSchema>,
  invocation: string,
) =>
  withSavedControllerAction(
    pool,
    scope,
    async (client, _row, action, _eligible, owner) => {
      const head = controllerSavedTrialHeadSchema.parse(input);
      if (
        !action.automatic_trial_id ||
        owner.source === 'action' ||
        owner.trial_id !== head.trial_id ||
        action.state !== 'unknown' ||
        !sameJson(controllerActionClaimSchema.strip().parse(head), scope) ||
        !action.request_sha256
      ) {
        throw stale();
      }
      const original = await client.execute(
        sql`SELECT request_sha256 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${head.trial_id} FOR UPDATE`,
      );
      if (
        !/^[a-f0-9]{64}$/u.test(invocation) ||
        original.rows[0]?.['request_sha256'] !== invocation
      ) {
        throw stale();
      }
      await commitSavedHead(client, scope, head);
    },
    input.trial_id,
  );

export const closeControllerSavedGrade = (
  pool: Database,
  scope: Scope,
  trial: string,
  status: 'failed' | 'cancelled',
) =>
  withSavedControllerAction(
    pool,
    scope,
    async (client, _row, action) => {
      if (action.automatic_trial_id && action.automatic_trial_id !== trial) {
        throw stale();
      }
      await client.execute(
        sql`UPDATE malm.trial_actions SET state=${status} WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial} AND state IN ('queued','requested','unknown')`,
      );
    },
    trial,
  );

export const finishControllerSavedAction = (
  pool: Database,
  scope: Scope,
  proof: z.infer<typeof controllerSavedStopSchema>,
  trial?: string,
) =>
  withSavedControllerAction(
    pool,
    scope,
    async (client, row, action, _eligible, owner) => {
      const stopped = savedStop(action, proof);
      if (action.phase !== 'saved') {
        throw stale();
      }
      const pending = await client.execute(
        sql`SELECT 1 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid
        AND (${action.automatic_trial_id ?? null}::text IS NULL OR trial_id=${action.automatic_trial_id ?? null})
        AND (state IN ('queued','requested','unknown') OR (reviewer->>'placement_requested'='true' AND reviewer->'release_proof'='null'::jsonb)) LIMIT 1`,
      );
      if (pending.rows.length) {
        throw stale();
      }
      if (action.automatic_trial_id && owner.source !== 'action') {
        await persistSavedAction(client, scope, owner, null);
        return;
      }
      const failed = await client.execute(
        sql`SELECT 1 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND state='failed' LIMIT 1`,
      );
      const failure = row.cancelled
        ? ('saved_cancelled' as const)
        : failed.rows.length
          ? ('saved_failed' as const)
          : undefined;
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
    },
    trial,
  );
