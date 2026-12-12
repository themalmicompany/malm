import { sql } from 'drizzle-orm';
import type { Database } from '../../../../database/connection.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { kubernetesReleaseProofSchema } from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import type { z } from 'zod';
import { withControllerAttempt } from '../ownership.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';
import type { controllerAttemptRowSchema } from '../ownership.schema.ts';
import { trialCaptureStateSchema, trialReleaseAggregateSchema } from './trial-capture.schema.ts';
import { conflict, persist } from './plans.ts';

type State = z.infer<typeof trialCaptureStateSchema>;
type AttemptRow = z.infer<typeof controllerAttemptRowSchema>;
type ReleaseProof = z.infer<typeof kubernetesReleaseProofSchema>;
type ReleaseCounts = z.infer<typeof trialReleaseAggregateSchema>;

export const readAcknowledgedTrialCapture = (pool: Database, scope: ControllerScope) =>
  withControllerAttempt(pool, scope, (_client, row) => {
    const capture = trialCaptureStateSchema.parse(row.capture);
    if (
      capture.state !== 'applied' ||
      !capture.verified ||
      capture.sha256 !== capture.verified.sha256 ||
      !row.checkpoint ||
      !row.pod_identity ||
      row.retention_state !== 'captured' ||
      canonicalJson(toJsonValue(capture.verified)).hash !==
        canonicalJson(toJsonValue(row.checkpoint)).hash
    ) {
      throw conflict();
    }
    return Promise.resolve({ capture, identity: row.pod_identity });
  });

/** True unless the capture is applied and acknowledged as the attempt's retained checkpoint. */
const captureNotReleasable = (state: State, row: AttemptRow) =>
  state.state !== 'applied' ||
  !state.verified ||
  row.retention_state !== 'captured' ||
  !row.pod_identity ||
  !row.checkpoint ||
  canonicalJson(toJsonValue(row.checkpoint)).hash !==
    canonicalJson(toJsonValue(state.verified)).hash;

/** True unless the fresh absence proof names this acknowledgement and pod identity. */
const releaseProofDiffers = (state: State, row: AttemptRow, proof: ReleaseProof) =>
  state.sha256 !== proof.acknowledgement_sha256 ||
  state.verified?.sha256 !== proof.acknowledgement_sha256 ||
  canonicalJson(toJsonValue(row.pod_identity)).hash !==
    canonicalJson(toJsonValue(proof.identity)).hash ||
  Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000;

const settledExecutionStatus = (counts: ReleaseCounts) =>
  counts.unknown || counts.report_status === 'unknown'
    ? counts.cancel_requested
      ? 'cancelled'
      : 'unknown'
    : counts.failed || counts.report_status === 'failed'
      ? 'failed'
      : counts.cancelled || counts.report_status === 'cancelled'
        ? 'cancelled'
        : 'completed';

const releasedExecutionStatus = (counts: ReleaseCounts) =>
  counts.held
    ? counts.cancel_requested
      ? 'stopping'
      : 'running'
    : !counts.report_ready
      ? 'finalizing'
      : settledExecutionStatus(counts);

/** Release only after durable capture acknowledgement and observed PVC/PV absence. */
export const releaseCapturedTrial = (
  pool: Database,
  scope: ControllerScope,
  value: z.infer<typeof kubernetesReleaseProofSchema>,
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const proof = kubernetesReleaseProofSchema.parse(value);
    const state = trialCaptureStateSchema.parse(row.capture);
    if (captureNotReleasable(state, row) || releaseProofDiffers(state, row, proof)) {
      throw conflict();
    }
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET reserved_bytes=reserved_bytes-${state.reserved_bytes},reserved_operations=reserved_operations-${state.reserved_operations},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    state.reserved_bytes = 0;
    state.reserved_operations = 0;
    state.release_proof = proof;
    state.release_receipt_pending = true;
    await persist(client, scope, state);
    await client.execute(
      sql`UPDATE malm.attempts SET retention_state='released',released_at=clock_timestamp(),updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
    );
    const counts = trialReleaseAggregateSchema.parse(
      (
        await client.execute(sql`SELECT
    count(*) FILTER (WHERE a.released_at IS NULL) AS held,
    count(*) FILTER (WHERE a.status='failed') AS failed,
    count(*) FILTER (WHERE a.status='cancelled') AS cancelled,
    count(*) FILTER (WHERE a.status='unknown') AS unknown,
    bool_and(s.result_head->>'protocol'='controller_results_v1' AND s.result_head->>'request_id'=${scope.request_id}) IS TRUE AS report_ready,
    bool_or(e.cancel_requested_at IS NOT NULL) AS cancel_requested,
    max(s.result_head->>'status') AS report_status
    FROM malm.attempts a JOIN malm.executions e ON e.id=a.execution_id AND e.org_id=a.org_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
    WHERE a.org_id=${scope.org_id}::uuid AND a.execution_id=${scope.execution_id}::uuid AND a.request_id=${scope.request_id}::uuid`)
      ).rows[0],
    );
    const status = releasedExecutionStatus(counts);
    await client.execute(
      sql`UPDATE malm.executions SET status=${status},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
    return { capture: state, status };
  });
