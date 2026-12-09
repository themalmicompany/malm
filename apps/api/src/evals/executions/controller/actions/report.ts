import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { ApiError, toJsonValue } from '@malm/contracts';
import { controllerActionClaimSchema, controllerExecutionActionSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import {
  withControllerAction,
  lockControllerActionWork,
  markControllerActionUncertain,
} from './ownership.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';
import { readTrialProgress } from '../../history/trials.ts';
import { isControllerResultShapeUnavailable } from '../../../results/controller.ts';
import { capturePrefix } from '../../../execution-workers/evidence/allocation.ts';
import type { controllerActionWorkRowSchema } from './actions.schema.ts';
import { scopeControllerConnections } from '../credential-gates.ts';

export type Scope = z.infer<typeof controllerActionClaimSchema>;
export const conflict = () =>
  new ApiError(
    409,
    'EXECUTION_REPORT_CONFLICT',
    'Preserve the original report action and its result pages.',
  );

/**
 * Report timing is keyed by the report request revision and kept outside the hashed action, so a
 * retry of the same revision keeps its first claim and a later revision records its own row.
 */
const recordReportClaim = (client: Transaction, scope: Scope) =>
  client.execute(
    sql`INSERT INTO malm.report_timings(org_id,execution_id,request_id,claimed_at) VALUES (${scope.org_id}::uuid,${scope.execution_id}::uuid,${scope.request_id}::uuid,clock_timestamp()) ON CONFLICT (execution_id,request_id) DO UPDATE SET claimed_at=COALESCE(malm.report_timings.claimed_at,EXCLUDED.claimed_at)`,
  );

export const controllerReportKey = (
  scope: Scope,
  hash: string,
  kind: 'page' | 'manifest' | 'interactive',
) =>
  `${capturePrefix({ org_id: scope.org_id, evaluation_id: scope.evaluation_id, id: scope.execution_id })}/controller-results/${scope.request_id}/${hash}/${kind}.json`;

export const pendingControllerReports = async (pool: Database, controllerId: string) => {
  const candidates = await pool.execute(
    sql`SELECT * FROM malm.pending_controller_reports(${controllerId}::uuid, 32)`,
  );
  const rows = await Promise.all(
    candidates.rows.map(async (candidate) => {
      const orgId = String(candidate['org_id']);
      const executionId = String(candidate['execution_id']);
      return pool.transaction(async (client) => {
        await scopeControllerConnections(client, orgId);
        return client.execute(sql`SELECT e.org_id,e.evaluation_id,e.id AS execution_id,r.id AS request_id,
        ${controllerId}::uuid AS controller_id,(r.request->>'action_revision')::int AS action_revision
        FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
        LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
        WHERE e.org_id=${orgId}::uuid AND e.id=${executionId}::uuid
          AND jsonb_typeof(e.selection->'manifest')='object'
          AND NOT EXISTS(SELECT 1 FROM malm.trial_actions t WHERE t.org_id=e.org_id AND t.execution_id=e.id
            AND (t.automatic_action IS NOT NULL OR (t.request_id=e.current_request_id AND
              (t.state IN ('queued','requested','unknown') OR (t.reviewer->>'placement_requested'='true' AND t.reviewer->'release_proof'='null'::jsonb)))))
          AND ((s.action IS NOT NULL AND s.action->'scope'->>'request_id'=r.id::text
              AND s.action->'scope'->>'controller_id'=${controllerId}
              AND s.action->>'state'='finished' AND s.action->>'phase' IN ('trials','saved','preparation'))
            OR ((s.action IS NULL OR s.action->'scope'->>'request_id'<>r.id::text)
              AND ((s.preparation IS NULL AND e.cancel_requested_at IS NOT NULL) OR r.kind='rerun')))
          AND e.status IN ('completed','failed','cancelled','unknown','finalizing','stopping')
          AND NOT EXISTS(SELECT 1 FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id AND a.released_at IS NULL)`);
      });
    }),
  );
  return controllerActionClaimSchema.array().parse(rows.flatMap((result) => result.rows));
};

/**
 * A report action's only `TRIAL_CHECKPOINT_UNAVAILABLE` source is `readControllerResultRow`, which
 * validates frozen row-local trial evidence and performs no object I/O. Storage and network
 * failures keep their own error. A row that fails its schema can clear on a rollout, so it is
 * not evidence loss either. Both stay retryable.
 */
export const controllerReportFailureIsPermanent = (error: unknown) =>
  error instanceof ApiError &&
  error.code === 'TRIAL_CHECKPOINT_UNAVAILABLE' &&
  !isControllerResultShapeUnavailable(error);

/**
 * Record a frozen-evidence failure once and settle the execution. The action stays `unknown`
 * because the report cursor constraint requires a final checkpoint for `finished`.
 */
const settleControllerReportUnavailable = (pool: Database, scope: Scope) =>
  withControllerAction(pool, scope, async (client, row, action) => {
    if (action.phase !== 'report') {
      throw conflict();
    }
    if (action.state === 'finished') {
      return;
    }
    const next = controllerExecutionActionSchema.parse({
      ...action,
      state: 'unknown',
      failure: 'report_evidence_unavailable',
    });
    const status = row.cancelled ? 'cancelled' : 'failed';
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    await client.execute(
      sql`UPDATE malm.executions SET status=${status},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
  });

/** The report action's catch: settle permanent evidence loss once; retry everything else. */
export const handleControllerReportFailure = async (
  pool: Database,
  scope: Scope,
  error: unknown,
) => {
  if (controllerReportFailureIsPermanent(error)) {
    await settleControllerReportUnavailable(pool, scope);
  } else {
    await markControllerActionUncertain(pool, scope);
  }
};

/** One authoritative review/release predicate for report discovery, claim and publication. */
export const requireReviewObligations = async (client: Transaction, scope: Scope) => {
  const held = await client.execute(
    sql`SELECT 1 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid
      AND (automatic_action IS NOT NULL OR state IN ('queued','requested','unknown')
        OR (reviewer->>'placement_requested'='true' AND reviewer->'release_proof'='null'::jsonb)) LIMIT 1`,
  );
  if (held.rows.length) {
    throw conflict();
  }
};

const reportAction = (scope: Scope, artifact: string, before: number) =>
  controllerExecutionActionSchema.parse({
    protocol: 'controller_execution_action_v1',
    scope,
    phase: 'report',
    state: 'claimed',
    artifact_sha256: artifact,
    resources: {
      concurrency: 1,
      cpu_millis: 500,
      memory_mib: 768,
      disk_mib: 128,
      pids: 192,
      timeout_seconds: 0,
      model_calls: 0,
      model_tokens: 0,
    },
    report: {
      before_ordinal: before,
      head: null,
      final_checkpoint: null,
      entries: 0,
      bytes: 0,
      operations: 0,
      inflight: null,
    },
    lease_expires_at: new Date(Date.now() + 120000).toISOString(),
  });

type WorkRow = z.infer<typeof controllerActionWorkRowSchema>;

const rowStillOpen = (row: WorkRow) =>
  !row.selection_manifest ||
  row.automatic_review_owner ||
  !['completed', 'failed', 'cancelled', 'unknown', 'finalizing', 'stopping'].includes(row.status) ||
  row.output_reserved_bytes ||
  row.output_reserved_operations;

const trialsStillActive = (progress: Awaited<ReturnType<typeof readTrialProgress>>) =>
  progress.retained ||
  progress.queued ||
  progress.preparing ||
  progress.running ||
  progress.finalizing ||
  progress.stopping;

const requireClosedReport = async (client: Transaction, scope: Scope, row: WorkRow) => {
  const progress = await readTrialProgress(
    client,
    scope.org_id,
    scope.evaluation_id,
    scope.execution_id,
  );
  if (rowStillOpen(row) || trialsStillActive(progress)) {
    throw conflict();
  }
  const held = await client.execute(
    sql`SELECT 1 FROM malm.attempts WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND (released_at IS NULL OR capture->>'release_receipt_pending'='true') LIMIT 1`,
  );
  if (held.rows.length) {
    throw conflict();
  }
  await requireReviewObligations(client, scope);
};

/** Only an execution cancelled before preparation or a prepared, materialized rerun has no owner. */
const unownedReportClaimable = (row: WorkRow) => {
  const cancelledBeforePreparation =
    row.work_request.action === 'execute' &&
    row.cancelled &&
    !row.preparation &&
    !row.prepared_image;
  const rerun =
    row.work_request.action === 'rerun' && row.prepared_image && row.materialization_complete;
  return cancelledBeforePreparation || rerun;
};

/** A new report pins its own runtime; original preparation and task artifacts stay immutable. */
export const claimUnownedControllerReport = (pool: Database, value: Scope, artifact: string) => {
  const scope = controllerActionClaimSchema.parse(value);
  return pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    const row = await lockControllerActionWork(client, scope);
    if (row.controller_action) {
      return null;
    }
    if (!unownedReportClaimable(row)) {
      throw conflict();
    }
    await requireClosedReport(client, scope, row);
    const action = reportAction(scope, artifact, row.materialized_count);
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(action)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    await client.execute(
      sql`UPDATE malm.executions SET status='finalizing',updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
    await recordReportClaim(client, scope);
    return action;
  });
};

/** A terminal selection is frozen while its bounded result index is assembled. */
export const claimControllerReport = (pool: Database, scope: Scope) =>
  withControllerAction(pool, scope, async (client, row, action) => {
    if (action.phase === 'report') {
      return action;
    }
    if (action.state !== 'finished') {
      throw conflict();
    }
    await requireClosedReport(client, scope, row);
    const next = controllerExecutionActionSchema.parse({
      ...action,
      ...reportAction(scope, action.artifact_sha256, row.materialized_count),
      request_sha256: undefined,
    });
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    await client.execute(
      sql`UPDATE malm.executions SET status='finalizing',updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
    await recordReportClaim(client, scope);
    return next;
  });
