import { sql } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';
import type { z } from 'zod';
import {
  executionAttemptStatusRowSchema,
  executionReviewStatusRowSchema,
  executionStatusMetadataRowSchema,
  unmaterializedDispositionSchema,
  type kubernetesStatusExecutionSchema,
} from './status.schema.ts';
import { selection, unmaterializedDisposition } from './trials.ts';
import { latestSavedGrade, trialVerdictSql } from './verdicts.ts';
import { buildKubernetesStatus } from './status.ts';

type Execution = z.infer<typeof kubernetesStatusExecutionSchema>;
type StatusScope = { org: string; evaluation: string; execution: Execution };

const readAttemptRows = async (client: Transaction, scope: StatusScope) => {
  const { org, evaluation, execution } = scope;
  return (
    await client.execute(sql`SELECT
      e.org_id,e.id AS execution_id,s.trial_id,s.attempt,
      COALESCE(a.request_id,e.current_request_id) AS request_id,
      a.controller_id,COALESCE(a.controller_epoch,0) AS controller_epoch,
      COALESCE(a.status,'queued') AS status,
      to_char(a.claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS claimed_at,
      to_char(a.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS start_granted_at,
      to_char(a.released_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS released_at,
      COALESCE(a.may_have_started,false) AS task_may_have_started,
      a.pod_identity,a.failure AS safe_failure,
      to_char(a.checkpoint_applied_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS capture_checkpoint_applied_at,
      a.checkpoint->>'sha256' AS checkpoint_sha256,
      a.capture->>'state' AS capture_state,
      a.capture->>'sha256' AS capture_sha256,
      a.capture->'stop_proof' AS stop_proof,
      a.capture->'release_proof' AS release_proof,
      a.capture->>'release_receipt_pending' AS release_receipt_pending,
      a.capture->'outcome' AS capture_outcome,
      g.outcome AS saved_outcome,
      ${trialVerdictSql} AS verdict,
      ${unmaterializedDisposition} AS unmaterialized_disposition
      ${selection(
        org,
        evaluation,
        execution.id,
        undefined,
        latestSavedGrade(execution.work_request.action_revision),
      )}`)
  ).rows;
};

const readReviews = async (client: Transaction, scope: StatusScope) => {
  const { org, execution } = scope;
  return (
    await client.execute(sql`SELECT
      trial_id,attempt AS attempt,request_id,state,
      automatic_action IS NOT NULL AS automatic,
      automatic_action->>'state' AS action_state,
      checkpoint->>'sha256' AS checkpoint_sha256,
      to_char(claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS claimed_at,
      to_char(launch_granted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS launch_granted_at,
      to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS grade_committed_at,
      reviewer
      FROM malm.trial_actions
      WHERE org_id=${org} AND execution_id=${execution.id} AND request_id=${execution.work_request.request_id}`)
  ).rows.map((row) => executionReviewStatusRowSchema.parse(row));
};

// The controller writes the first execution_states row when it observes work.
// Before that the execution is queued with nothing yet reported.
const noStatusMetadata = {
  result_head: null,
  checkpoint: null,
  preparation_failure: null,
  execution_failure: null,
  capacity_wait: null,
};

const readStatusMetadata = async (client: Transaction, scope: StatusScope) => {
  const { org, evaluation, execution } = scope;
  const metadataRow = (
    await client.execute(sql`SELECT
      s.result_head,s.checkpoint,
      CASE WHEN s.action->>'failure'='preparation_failed' THEN s.action->'failure_cause' END AS preparation_failure,
      CASE WHEN s.action->>'failure'='release_replaced' THEN s.action->'failure_cause' END AS execution_failure,
      s.capacity_wait
      FROM malm.execution_states s
      JOIN malm.executions e ON e.org_id=s.org_id AND e.id=s.execution_id
      WHERE s.org_id=${org} AND e.evaluation_id=${evaluation} AND s.execution_id=${execution.id}`)
  ).rows[0];
  return metadataRow ? executionStatusMetadataRowSchema.parse(metadataRow) : noStatusMetadata;
};

export const readKubernetesStatus = async (client: Transaction, scope: StatusScope) => {
  const attemptRows = await readAttemptRows(client, scope);
  const attempts = attemptRows
    .filter((row) => row['trial_id'] !== null)
    .map((row) => executionAttemptStatusRowSchema.parse(row));
  const unmaterialized = unmaterializedDispositionSchema.parse(
    attemptRows[0]?.['unmaterialized_disposition'] ?? null,
  );
  const reviews = await readReviews(client, scope);
  const metadata = await readStatusMetadata(client, scope);
  return buildKubernetesStatus({
    execution: scope.execution,
    attempts,
    reviews,
    unmaterialized,
    preparation_failure: metadata.preparation_failure,
    execution_failure: metadata.execution_failure,
    capacity_wait: metadata.capacity_wait,
    report: {
      head: metadata.result_head ?? null,
      checkpoint: metadata.checkpoint ?? null,
    },
  });
};
