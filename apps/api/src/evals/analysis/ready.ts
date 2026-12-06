import { sql } from 'drizzle-orm';
import type { Transaction } from '../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import {
  analysisInputLimits,
  analysisReadySelectionSchema,
  controllerResultEntrySchema,
  controllerSavedTrialHeadSchema,
  controllerTrialVerdictSchema,
  trialAt,
} from '@malm/eval-contracts';
import type { controllerActionClaimSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { readTrialProgress, selection } from '../executions/history/trials.ts';
import { latestSavedGrade } from '../executions/history/verdicts.ts';
import {
  analysisReadyRowSchema,
  analysisReadySourceCheckpointSchema,
  analysisReadySourceQueryRowSchema,
} from './analysis.schema.ts';

export type ReadyAnalysisRow = z.infer<typeof analysisReadyRowSchema>;
export type ReadyAnalysisEntry = z.infer<typeof controllerResultEntrySchema>;
export type ReadyAnalysisScope = Omit<
  z.infer<typeof controllerActionClaimSchema>,
  'controller_id'
> & { controller_id: string | null };
export type ReadyAnalysisSelection = {
  config: z.infer<typeof analysisReadySourceQueryRowSchema>['config_snapshot'];
  scope: ReadyAnalysisScope;
  selection: z.infer<typeof analysisReadySelectionSchema>;
  rows: ReadyAnalysisRow[];
};

const closedAttemptStatus = new Set(['completed', 'failed', 'cancelled', 'unknown']);

/** A row selected by the shared predicate always has its checkpoint and a closed status. */
type SelectedReadyRow = ReadyAnalysisRow & {
  checkpoint: NonNullable<ReadyAnalysisRow['checkpoint']>;
  status: string;
};

/**
 * A selected slot is ready only when its current-request attempt has acknowledged sanitized
 * evidence, its retained workspace is released, and any current verified grade belongs to that
 * attempt. Counting and ordering are pure so preview and unit tests share one definition.
 */
const readyRowSelected = (row: ReadyAnalysisRow): row is SelectedReadyRow =>
  row.current &&
  row.sanitized &&
  row.released &&
  row.checkpoint !== null &&
  row.status !== null &&
  closedAttemptStatus.has(row.status);

export const readyAnalysisSelection = (
  total: number,
  rows: readonly ReadyAnalysisRow[],
): z.infer<typeof analysisReadySelectionSchema> => {
  const trials: z.infer<typeof analysisReadySelectionSchema>['trials'] = [];
  const unavailable: z.infer<typeof analysisReadySelectionSchema>['unavailable'] = [];
  for (const row of rows) {
    if (readyRowSelected(row)) {
      trials.push({
        trial_id: row.trial_id,
        attempt: row.attempt,
        checkpoint_sha256: row.checkpoint.sha256,
        grading_checkpoint_sha256: row.grading_checkpoint_sha256,
      });
      continue;
    }
    unavailable.push({
      trial_id: row.trial_id,
      reason:
        !row.has_attempt || !row.current
          ? 'no_attempt'
          : row.sanitized
            ? 'not_released'
            : row.active
              ? 'running'
              : 'not_sanitized',
    });
  }
  return analysisReadySelectionSchema.parse({
    source: 'ready',
    selected: trials.length,
    total,
    sha256: canonicalJson(toJsonValue(trials)).hash,
    trials,
    unavailable,
  });
};

/** Freeze one selected slot as the exact result entry the analyst may cite. */
const readyEntry = (
  execution: string,
  config: ReadyAnalysisSelection['config'],
  row: ReadyAnalysisRow,
) => {
  if (row.ordinal === null || !row.task_may_have_started || row.checkpoint === null) {
    throw new ApiError(
      409,
      'ANALYSIS_SOURCE_UNAVAILABLE',
      'A ready source needs ordinal-selected Kubernetes attempts that may have started.',
    );
  }
  const trial = trialAt(execution, config, row.ordinal);
  if (trial.trial_id !== row.trial_id) {
    throw new ApiError(
      409,
      'ANALYSIS_SOURCE_UNAVAILABLE',
      'A ready source attempt does not belong to its selected trial ordinal.',
    );
  }
  const grading = row.outcome ? controllerTrialVerdictSchema.parse(row.outcome) : undefined;
  /**
   * The query also returns `g.outcome` for a saved grade that does not match this attempt, so the
   * saved head is only parsed strictly, and only frozen, when its source and checkpoint matched.
   */
  const gradingRevision =
    row.grading_checkpoint_sha256 !== null && row.grading_revision !== null
      ? controllerSavedTrialHeadSchema.parse(row.grading_revision)
      : undefined;
  return {
    trial_id: trial.trial_id,
    scenario_id: trial.scenario_id,
    coding_agent_index: trial.coding_agent_index,
    repetition: trial.repetition,
    attempt: row.attempt,
    ordinal: row.ordinal,
    status: controllerResultEntrySchema.shape.status.parse(row.status),
    task_may_have_started: row.task_may_have_started,
    checkpoint: row.checkpoint,
    ...(grading ? { grading } : {}),
    ...(gradingRevision ? { grading_revision: gradingRevision } : {}),
  } satisfies ReadyAnalysisEntry;
};

/**
 * Read the current ready-trial source without allocating a job or touching execution state.
 * The execution row is the admission gate: cancellation requested rejects every new source,
 * whether or not a finalized report already exists.
 */
export const selectReadyAnalysis = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
): Promise<ReadyAnalysisSelection> => {
  const found = await client.execute(
    sql`SELECT e.config AS config_snapshot,r.request AS work_request,e.cancel_requested_at,
      st.action->'scope'->>'controller_id' AS controller_id
    FROM malm.executions e
    LEFT JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
    LEFT JOIN malm.execution_states st ON st.org_id=e.org_id AND st.execution_id=e.id
    WHERE e.org_id=${org} AND e.evaluation_id=${evaluation} AND e.id=${execution}`,
  );
  if (!found.rows.length) {
    throw new ApiError(404, 'NOT_FOUND', 'Execution not found.');
  }
  const source = analysisReadySourceQueryRowSchema.parse(found.rows[0]);
  if (source.cancel_requested_at) {
    throw new ApiError(
      409,
      'ANALYSIS_READY_SOURCE_CANCELLED',
      'Execution cancellation is requested. Wait for retained attempts to stop and release before selecting a ready source.',
    );
  }
  const progress = await readTrialProgress(client, org, evaluation, execution);
  if (progress.total === 0) {
    throw new ApiError(409, 'ANALYSIS_SOURCE_UNAVAILABLE', 'The execution has no selected trials.');
  }
  if (progress.total > analysisInputLimits.attempts) {
    throw new ApiError(
      409,
      'ANALYSIS_SELECTION_TOO_LARGE',
      'Retained analysis input exceeds 500 selected attempts.',
    );
  }
  const revision = source.work_request.action_revision;
  const result = await client.execute(sql`
    SELECT s.trial_id AS trial_id,
      s.attempt AS attempt,
      (a.attempt IS NOT NULL) AS has_attempt,
      coalesce(a.request_id = e.current_request_id, false) AS current,
      coalesce(a.status IN ('queued','preparing','running','finalizing','stopping'), false) AS active,
      coalesce(
        a.attempt IS NOT NULL
        AND a.capture->>'state'='applied'
        AND a.capture->>'sha256'=a.checkpoint->>'sha256'
        AND a.capture->'verified'->>'sha256'=a.checkpoint->>'sha256'
        AND a.capture->'manifest'->>'redaction_checked'='true'
        AND a.checkpoint->>'sha256' IS NOT NULL,
        false
      ) AS sanitized,
      coalesce(
        a.retention_state='released'
        AND a.released_at IS NOT NULL
        AND a.capture->>'release_receipt_pending' IS DISTINCT FROM 'true',
        false
      ) AS released,
      a.checkpoint AS checkpoint,
      CASE WHEN g.outcome->>'source_sha256'=a.checkpoint->>'sha256'
        AND g.outcome->'checkpoint'->>'sha256'=g.checkpoint->>'sha256'
      THEN g.checkpoint->>'sha256' END AS grading_checkpoint_sha256,
      a.status AS status,
      coalesce(a.may_have_started, false) AS task_may_have_started,
      CASE WHEN s.trial_id IS NULL THEN NULL ELSE
        (split_part(s.trial_id,'-',2)::int * jsonb_array_length(e.config->'agents')
          + s.coding_agent_index::int)
          * (e.config->'settings'->>'repetitions')::int + s.repetition::int - 1
      END AS ordinal,
      a.capture->'outcome' AS outcome,
      g.outcome AS grading_revision
    ${selection(org, evaluation, execution, undefined, latestSavedGrade(revision))}
    ORDER BY ordinal ASC NULLS LAST, s.trial_id COLLATE "C", attempt`);
  const rows = result.rows.map((row) => analysisReadyRowSchema.parse(row));
  const selected = readyAnalysisSelection(progress.total, rows);
  return {
    config: source.config_snapshot,
    scope: {
      org_id: org,
      evaluation_id: evaluation,
      execution_id: execution,
      request_id: source.work_request.request_id,
      controller_id: source.controller_id,
      action_revision: revision,
    },
    selection: selected,
    rows: rows.filter(readyRowSelected),
  };
};

/** Freeze one verified ready selection as the stored source that admission owns. */
export const storedReadySource = (
  config: ReadyAnalysisSelection['config'],
  selection: ReadyAnalysisSelection['selection'],
  rows: ReadyAnalysisRow[],
  scope: ReadyAnalysisSelection['scope'],
) => {
  const controllerId = scope.controller_id;
  if (!controllerId) {
    throw new ApiError(
      409,
      'ANALYSIS_SOURCE_UNAVAILABLE',
      'A ready analysis source needs a controller-owned attempt selection.',
    );
  }
  return analysisReadySourceCheckpointSchema.parse({
    kind: 'ready',
    scope: { ...scope, controller_id: controllerId },
    selection,
    entries: rows.map((row) => readyEntry(scope.execution_id, config, row)),
    config,
  });
};
