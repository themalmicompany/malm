import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { canonicalJson, sameJson, toJsonValue } from '@malm/contracts';
import {
  controllerResultEntrySchema,
  checkpointReferenceSchema,
  nativeCheckpointLimits,
  controllerExecutionSummarySchema,
  controllerExecutionCheckpointSchema,
  controllerExecutionResultHeadSchema,
  controllerGradingSummarySchema,
  type controllerExecutionActionSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { withControllerAction } from './ownership.ts';
import { readTrialProgress } from '../../history/trials.ts';
import { latestSavedGrade, trialVerdictSql } from '../../history/verdicts.ts';
import type { controllerActionWorkRowSchema } from './actions.schema.ts';
import { controllerGradingCountsSchema } from './actions.schema.ts';
import { conflict, controllerReportKey, requireReviewObligations, type Scope } from './report.ts';

type Action = z.infer<typeof controllerExecutionActionSchema>;
type Reference = z.infer<typeof checkpointReferenceSchema>;
type Summary = z.infer<typeof controllerExecutionSummarySchema>;
type Manifest = z.infer<typeof controllerExecutionCheckpointSchema>;

const recordReportCommit = (client: Transaction, scope: Scope) =>
  client.execute(
    sql`INSERT INTO malm.report_timings(org_id,execution_id,request_id,committed_at) VALUES (${scope.org_id}::uuid,${scope.execution_id}::uuid,${scope.request_id}::uuid,clock_timestamp()) ON CONFLICT (execution_id,request_id) DO UPDATE SET committed_at=COALESCE(malm.report_timings.committed_at,EXCLUDED.committed_at)`,
  );

/** Refuses held attempts and reports whether every started attempt passed redaction. */
const requireReleasedAttempts = async (client: Transaction, scope: Scope) => {
  const result = await client.execute(sql`SELECT
    count(*) FILTER (WHERE released_at IS NULL OR capture->>'release_receipt_pending'='true') AS held,
    bool_and(CASE WHEN may_have_started THEN COALESCE((capture->'manifest'->>'redaction_checked')::boolean,false) ELSE true END) AS sanitized
    FROM malm.attempts WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`);
  const held = result.rows[0]?.['held'];
  if (held !== '0' && held !== 0) {
    throw conflict();
  }
  return { sanitized: result.rows[0]?.['sanitized'] !== false };
};

const reportStatus = (
  action: Action,
  failedReview: boolean,
  progress: Awaited<ReturnType<typeof readTrialProgress>>,
) =>
  action.failure === 'saved_cancelled'
    ? 'cancelled'
    : action.failure === 'saved_failed' || failedReview
      ? 'failed'
      : progress.unknown
        ? 'unknown'
        : progress.failed
          ? 'failed'
          : progress.cancelled
            ? 'cancelled'
            : 'completed';

const summaryFor = async (
  client: Transaction,
  scope: Scope,
  owned: { row: z.infer<typeof controllerActionWorkRowSchema>; action: Action },
) => {
  const { row, action } = owned;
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
  const released = await requireReleasedAttempts(client, scope);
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
  return controllerExecutionSummarySchema.parse({
    ...scope,
    protocol: 'controller_execution_checkpoint_v1',
    sequence: 1,
    status: reportStatus(action, failedJudging.rows.length > 0, progress),
    config_sha256: canonicalJson(toJsonValue(row.config)).hash,
    input_sha256: row.input_manifest.sha256,
    preparation_sha256: row.preparation ? canonicalJson(toJsonValue(row.preparation)).hash : null,
    selection_sha256: selection.sha256,
    progress,
    result_pages: cursor.head,
    result_entries: cursor.entries,
    redaction_checked: released.sanitized,
    grading: controllerGradingSummarySchema.parse({
      ...gradingCounts,
      total: progress.total,
      incomplete: progress.total - gradingCounts.passed - gradingCounts.failed,
    }),
  });
};

export const readControllerReportSummary = (pool: Database, scope: Scope) =>
  withControllerAction(pool, scope, (client, row, action) =>
    summaryFor(client, scope, { row, action }),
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
  transfer: { bytes: number; operations: number },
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
      sql`UPDATE malm.execution_states SET uploaded_bytes=uploaded_bytes+${transfer.bytes},upload_operations=upload_operations+${transfer.operations},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
  });

type ReportCursor = NonNullable<Action['report']>;
type Canonical = ReturnType<typeof canonicalJson>;

const finalCheckpointDiffers = (cursor: ReportCursor, ref: Reference, canonical: Canonical) =>
  !cursor.final_checkpoint ||
  !sameJson(cursor.final_checkpoint, ref) ||
  canonical.hash !== ref.sha256;

const inflightManifestDiffers = (cursor: ReportCursor, ref: Reference) =>
  !cursor.inflight ||
  cursor.inflight.kind !== 'manifest' ||
  !sameJson(cursor.inflight.checkpoint, ref);

const manifestReferenceDiffers = (scope: Scope, ref: Reference, canonical: Canonical) =>
  ref.key !== controllerReportKey(scope, canonical.hash, 'manifest') ||
  ref.sha256 !== canonical.hash ||
  ref.bytes !== canonical.bytes.length ||
  ref.bytes > nativeCheckpointLimits.metadata;

/** The manifest must equal the server summary apart from concurrency, inline HTML and files. */
const manifestDiffersFromSummary = (manifest: Manifest, expected: Summary) =>
  !sameJson(
    {
      ...manifest,
      progress: {
        ...manifest.progress,
        effective_concurrency: expected.progress.effective_concurrency,
      },
    },
    { ...expected, inline_report_html: manifest.inline_report_html, files: manifest.files },
  );

/** Publish the parent only after all selected evidence is released and every index page acknowledged. */
export const commitControllerReport = (
  pool: Database,
  scope: Scope,
  report: { manifest: Manifest; reference: Reference },
) =>
  withControllerAction(pool, scope, async (client, row, action) => {
    const manifest = controllerExecutionCheckpointSchema.parse(report.manifest);
    const ref = checkpointReferenceSchema.parse(report.reference);
    const cursor = action.report;
    const canonical = canonicalJson(toJsonValue(manifest));
    if (action.phase !== 'report' || !cursor) {
      throw conflict();
    }
    if (action.state === 'finished') {
      if (finalCheckpointDiffers(cursor, ref, canonical)) {
        throw conflict();
      }
      return;
    }
    await requireReviewObligations(client, scope);
    const expected = await summaryFor(client, scope, { row, action });
    if (
      inflightManifestDiffers(cursor, ref) ||
      manifestReferenceDiffers(scope, ref, canonical) ||
      manifestDiffersFromSummary(manifest, expected)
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
