import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { ApiError, canonicalJson, sameJson, toJsonValue } from '@malm/contracts';
import {
  controllerActionClaimSchema,
  controllerExecutionActionSchema,
  controllerResultEntrySchema,
  controllerResultPageSchema,
  trialAt,
  checkpointReferenceSchema,
  nativeCheckpointLimits,
  controllerExecutionSummarySchema,
  controllerExecutionCheckpointSchema,
  controllerExecutionResultHeadSchema,
  controllerGradingSummarySchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import {
  withControllerAction,
  lockControllerActionWork,
  markControllerActionUncertain,
} from './ownership.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';
import { readTrialProgress } from '../../history/trials.ts';
import { latestSavedGrade, trialVerdictSql } from '../../history/verdicts.ts';
import {
  isControllerResultShapeUnavailable,
  readControllerResultRow,
} from '../../../results/controller.ts';
import { capturePrefix } from '../../../execution-workers/evidence/allocation.ts';
import type { controllerActionWorkRowSchema } from './actions.schema.ts';
import { scopeControllerConnections } from '../credential-gates.ts';
import { controllerGradingCountsSchema, controllerReportPageRowSchema } from './actions.schema.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
const conflict = () =>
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

const recordReportCommit = (client: Transaction, scope: Scope) =>
  client.execute(
    sql`INSERT INTO malm.report_timings(org_id,execution_id,request_id,committed_at) VALUES (${scope.org_id}::uuid,${scope.execution_id}::uuid,${scope.request_id}::uuid,clock_timestamp()) ON CONFLICT (execution_id,request_id) DO UPDATE SET committed_at=COALESCE(malm.report_timings.committed_at,EXCLUDED.committed_at)`,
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
const requireReviewObligations = async (client: Transaction, scope: Scope) => {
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

const requireClosedReport = async (
  client: Transaction,
  scope: Scope,
  row: z.infer<typeof controllerActionWorkRowSchema>,
) => {
  const progress = await readTrialProgress(
    client,
    scope.org_id,
    scope.evaluation_id,
    scope.execution_id,
  );
  if (
    !row.selection_manifest ||
    row.automatic_review_owner ||
    !['completed', 'failed', 'cancelled', 'unknown', 'finalizing', 'stopping'].includes(
      row.status,
    ) ||
    progress.retained ||
    progress.queued ||
    progress.preparing ||
    progress.running ||
    progress.finalizing ||
    progress.stopping ||
    row.output_reserved_bytes ||
    row.output_reserved_operations
  ) {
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

/** A new report pins its own runtime; original preparation and task artifacts stay immutable. */
export const claimUnownedControllerReport = (pool: Database, value: Scope, artifact: string) => {
  const scope = controllerActionClaimSchema.parse(value);
  return pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    const row = await lockControllerActionWork(client, scope);
    if (row.controller_action) {
      return null;
    }
    const cancelledBeforePreparation =
      row.work_request.action === 'execute' &&
      row.cancelled &&
      !row.preparation &&
      !row.prepared_image;
    const rerun =
      row.work_request.action === 'rerun' && row.prepared_image && row.materialization_complete;
    if (!cancelledBeforePreparation && !rerun) {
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

/** Read immutable selected attempts in reverse batches so pages can be linked without a giant manifest. */
export const readControllerReportPage = (pool: Database, scope: Scope) =>
  withControllerAction(pool, scope, async (client, row, action) => {
    const cursor = action.report;
    const selection = row.selection_manifest;
    if (action.phase !== 'report' || !cursor || !selection) {
      throw conflict();
    }
    if (cursor.before_ordinal === 0) {
      return null;
    }
    const result = await client.execute(
      sql`SELECT a.trial_id,a.attempt,a.status,a.task_may_have_started,a.checkpoint,a.capture->'outcome' AS outcome,a.ordinal::float8 AS ordinal,g.outcome AS grading_revision
        FROM (SELECT DISTINCT ON (scenario_index,agent_index,repetition) scenario_index,agent_index,repetition,attempt,org_id,execution_id,trial_id,status,may_have_started AS task_may_have_started,checkpoint,capture,((scenario_index*${row.config.agents.length}+agent_index)*${row.config.settings.repetitions}+repetition-1) AS ordinal FROM malm.attempts WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND ((scenario_index*${row.config.agents.length}+agent_index)*${row.config.settings.repetitions}+repetition-1)<${cursor.before_ordinal} ORDER BY scenario_index DESC,agent_index DESC,repetition DESC,attempt DESC LIMIT 100) a
        ${latestSavedGrade(scope.action_revision)} ORDER BY a.ordinal DESC`,
    );
    const entries = [];
    if (result.rows.length !== Math.min(100, cursor.before_ordinal)) {
      throw conflict();
    }
    for (const raw of result.rows.toReversed()) {
      const {
        outcome,
        grading_revision: gradingRevision,
        ...item
      } = controllerReportPageRowSchema.parse(raw);
      const trial = trialAt(
        scope.execution_id,
        row.config,
        selection.ordinals?.[item.ordinal] ?? item.ordinal,
      );
      if (trial.trial_id !== item.trial_id) {
        throw conflict();
      }
      if (item.task_may_have_started) {
        const source = await readControllerResultRow(
          client,
          scope.org_id,
          scope.evaluation_id,
          scope.execution_id,
          item,
        );
        if (!item.checkpoint || !sameJson(source.ref, item.checkpoint)) {
          throw conflict();
        }
      } else if (item.checkpoint) {
        throw conflict();
      }
      entries.push(
        controllerResultEntrySchema.parse({
          ...item,
          ...(outcome ? { grading: outcome } : {}),
          ...(gradingRevision ? { grading_revision: gradingRevision } : {}),
          scenario_id: trial.scenario_id,
          coding_agent_index: trial.coding_agent_index,
          repetition: trial.repetition,
        }),
      );
    }
    const page = controllerResultPageSchema.parse({
      ...scope,
      protocol: 'controller_result_page_v1',
      selection_sha256: selection.sha256,
      entries,
      next: cursor.head,
    });
    while (canonicalJson(toJsonValue(page)).bytes.length > nativeCheckpointLimits.metadata) {
      if (page.entries.length === 1) {
        throw conflict();
      }
      page.entries.shift();
    }
    return page;
  });

/** Every metadata I/O attempt is charged before the SDK call; uncertainty never refunds it. */
export const grantControllerReportTransfer = (
  pool: Database,
  scope: Scope,
  reference: z.infer<typeof checkpointReferenceSchema>,
  kind: 'page' | 'manifest',
  nextOrdinal: number,
  entries: number,
) =>
  withControllerAction(pool, scope, async (client, _row, action) => {
    const ref = checkpointReferenceSchema.parse(reference);
    const cursor = action.report;
    if (
      action.phase !== 'report' ||
      action.state === 'finished' ||
      !cursor ||
      ref.key !== controllerReportKey(scope, ref.sha256, kind) ||
      ref.bytes > nativeCheckpointLimits.metadata ||
      !Number.isSafeInteger(nextOrdinal) ||
      !Number.isSafeInteger(entries) ||
      nextOrdinal < 0 ||
      entries < 0 ||
      entries > 100 ||
      (kind === 'page'
        ? entries === 0 || nextOrdinal + entries !== cursor.before_ordinal
        : nextOrdinal !== 0 || entries !== 0 || cursor.before_ordinal !== 0)
    ) {
      throw conflict();
    }
    const inflight = { kind, checkpoint: ref, next_ordinal: nextOrdinal, entries };
    if (cursor.inflight && !sameJson(cursor.inflight, inflight)) {
      throw conflict();
    }
    const bytes = ref.bytes * 2;
    const next = {
      ...action,
      state: 'requested' as const,
      report: {
        ...cursor,
        bytes: cursor.bytes + bytes,
        operations: cursor.operations + 2,
        inflight,
      },
    };
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,uploaded_bytes=uploaded_bytes+${bytes},upload_operations=upload_operations+2,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
  });

export const acknowledgeControllerReportPage = (
  pool: Database,
  scope: Scope,
  reference: z.infer<typeof checkpointReferenceSchema>,
) =>
  withControllerAction(pool, scope, async (client, _row, action) => {
    const cursor = action.report;
    if (
      action.phase === 'report' &&
      cursor &&
      !cursor.inflight &&
      cursor.head &&
      sameJson(cursor.head, reference)
    ) {
      return;
    }
    if (
      action.phase !== 'report' ||
      !cursor ||
      !cursor.inflight ||
      cursor.inflight.kind !== 'page' ||
      !sameJson(cursor.inflight.checkpoint, reference)
    ) {
      throw conflict();
    }
    const next = {
      ...action,
      report: {
        ...cursor,
        before_ordinal: cursor.inflight.next_ordinal,
        head: reference,
        entries: cursor.entries + cursor.inflight.entries,
        inflight: null,
      },
    };
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
  });

const summaryFor = async (
  client: Transaction,
  scope: Scope,
  row: z.infer<typeof controllerActionWorkRowSchema>,
  action: z.infer<typeof controllerExecutionActionSchema>,
) => {
  const cursor = action.report;
  const selection = row.selection_manifest;
  if (
    action.phase !== 'report' ||
    !cursor ||
    !selection ||
    cursor.before_ordinal ||
    cursor.entries !== row.materialized_count
  ) {
    throw conflict();
  }
  const progress = await readTrialProgress(
    client,
    scope.org_id,
    scope.evaluation_id,
    scope.execution_id,
  );
  const result = await client.execute(sql`SELECT
    count(*) FILTER (WHERE released_at IS NULL OR capture->>'release_receipt_pending'='true') AS held,
    bool_and(CASE WHEN may_have_started THEN COALESCE((capture->'manifest'->>'redaction_checked')::boolean,false) ELSE true END) AS sanitized
    FROM malm.attempts WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`);
  const held = result.rows[0]?.['held'];
  if (held !== '0' && held !== 0) {
    throw conflict();
  }
  const gradingCounts = controllerGradingCountsSchema.parse(
    (
      await client.execute(sql`SELECT
    count(*) FILTER (WHERE ${trialVerdictSql}='passed') AS passed,
    count(*) FILTER (WHERE ${trialVerdictSql}='failed') AS failed
    FROM (SELECT DISTINCT ON (scenario_index,agent_index,repetition) attempt,org_id,execution_id,trial_id,status,checkpoint,capture,scenario_index,agent_index,repetition FROM malm.attempts WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid ORDER BY scenario_index,agent_index,repetition,attempt DESC) a
    ${latestSavedGrade(scope.action_revision)}`)
    ).rows[0],
  );
  const failedJudging = await client.execute(
    sql`SELECT 1 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid
      AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid
      AND state='failed' LIMIT 1`,
  );
  const status =
    action.failure === 'saved_cancelled'
      ? 'cancelled'
      : action.failure === 'saved_failed' || failedJudging.rows.length
        ? 'failed'
        : progress.unknown
          ? 'unknown'
          : progress.failed
            ? 'failed'
            : progress.cancelled
              ? 'cancelled'
              : 'completed';
  return controllerExecutionSummarySchema.parse({
    ...scope,
    protocol: 'controller_execution_checkpoint_v1',
    sequence: 1,
    status,
    config_sha256: canonicalJson(toJsonValue(row.config)).hash,
    input_sha256: row.input_manifest.sha256,
    preparation_sha256: row.preparation ? canonicalJson(toJsonValue(row.preparation)).hash : null,
    selection_sha256: selection.sha256,
    progress,
    result_pages: cursor.head,
    result_entries: cursor.entries,
    redaction_checked: result.rows[0]?.['sanitized'] !== false,
    grading: controllerGradingSummarySchema.parse({
      ...gradingCounts,
      total: progress.total,
      incomplete: progress.total - gradingCounts.passed - gradingCounts.failed,
    }),
  });
};

export const readControllerReportSummary = (pool: Database, scope: Scope) =>
  withControllerAction(pool, scope, (client, row, action) =>
    summaryFor(client, scope, row, action),
  );

export const readControllerReportJudgeFailures = (pool: Database, scope: Scope) =>
  withControllerAction(pool, scope, async (client, _row, action) => {
    if (action.phase !== 'report' || action.report?.before_ordinal !== 0) {
      throw conflict();
    }
    const result = await client.execute(sql`SELECT trial_id FROM malm.trial_actions
      WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND state='failed'`);
    return new Set(
      result.rows.map((row) => controllerResultEntrySchema.shape.trial_id.parse(row['trial_id'])),
    );
  });

export const grantControllerReportEvidenceTransfer = (
  pool: Database,
  scope: Scope,
  bytes: number,
  operations: number,
) =>
  withControllerAction(pool, scope, async (client, _row, action) => {
    if (
      action.phase !== 'report' ||
      action.state === 'finished' ||
      action.report?.before_ordinal !== 0
    ) {
      throw conflict();
    }
    await client.execute(
      sql`UPDATE malm.execution_states SET uploaded_bytes=uploaded_bytes+${bytes},upload_operations=upload_operations+${operations},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
  });

/** Publish the parent only after all selected evidence is released and every index page acknowledged. */
export const commitControllerReport = (
  pool: Database,
  scope: Scope,
  input: z.infer<typeof controllerExecutionCheckpointSchema>,
  reference: z.infer<typeof checkpointReferenceSchema>,
) =>
  withControllerAction(pool, scope, async (client, row, action) => {
    const manifest = controllerExecutionCheckpointSchema.parse(input);
    const ref = checkpointReferenceSchema.parse(reference);
    const cursor = action.report;
    const canonical = canonicalJson(toJsonValue(manifest));
    if (action.phase !== 'report' || !cursor) {
      throw conflict();
    }
    if (action.state === 'finished') {
      if (
        !cursor.final_checkpoint ||
        !sameJson(cursor.final_checkpoint, ref) ||
        canonical.hash !== ref.sha256
      ) {
        throw conflict();
      }
      return;
    }
    await requireReviewObligations(client, scope);
    const expected = await summaryFor(client, scope, row, action);
    if (
      !cursor.inflight ||
      cursor.inflight.kind !== 'manifest' ||
      !sameJson(cursor.inflight.checkpoint, ref) ||
      ref.key !== controllerReportKey(scope, canonical.hash, 'manifest') ||
      ref.sha256 !== canonical.hash ||
      ref.bytes !== canonical.bytes.length ||
      ref.bytes > nativeCheckpointLimits.metadata ||
      !sameJson(
        {
          ...manifest,
          progress: {
            ...manifest.progress,
            effective_concurrency: expected.progress.effective_concurrency,
          },
        },
        { ...expected, inline_report_html: manifest.inline_report_html, files: manifest.files },
      )
    ) {
      throw conflict();
    }
    const head = controllerExecutionResultHeadSchema.parse({
      ...scope,
      protocol: 'controller_execution_results_v1',
      manifest_sha256: ref.sha256,
      checkpoint: ref,
      status: manifest.status,
    });
    const next = {
      ...action,
      state: 'finished' as const,
      report: { ...cursor, inflight: null, final_checkpoint: ref },
    };
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,result_head=${toJsonValue(head)}::jsonb,checkpoint=${toJsonValue(ref)}::jsonb,last_event_seq=${manifest.sequence},last_event_sha256=${ref.sha256},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    await client.execute(
      sql`UPDATE malm.executions SET status=${manifest.status},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
    await recordReportCommit(client, scope);
  });
