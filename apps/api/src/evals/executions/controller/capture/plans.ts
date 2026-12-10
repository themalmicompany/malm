import { sql } from 'drizzle-orm';
import { v4 as randomUUID } from 'uuid';
import type { Transaction, Database } from '../../../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerTrialCheckpointSchema,
  controllerScopeSchema,
  kubernetesStopProofSchema,
  nativeCheckpointLimits,
  checkpointReferenceSchema,
  controllerResultHeadSchema,
  kubernetesReleaseProofSchema,
  controllerTrialVerdictSchema,
  controllerTrialExecutionFailureSchema,
  controllerTraceMissingCause,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import type { z } from 'zod';
import { withControllerAttempt } from '../ownership.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';
import { controllerInterruptionSchema } from '../ownership.schema.ts';
import { controllerCaptureWork } from './work.ts';
import { trialCaptureStateSchema, trialReleaseAggregateSchema } from './trial-capture.schema.ts';
import { captureVerificationOperations } from '../../../execution-workers/evidence/quota/profile.ts';
import { validateNativeFileScope } from '../../../execution-workers/evidence/allocation.ts';
import { trialCaptureKey } from './verify.ts';

type State = z.infer<typeof trialCaptureStateSchema>;
const conflict = () =>
  new ApiError(409, 'TRIAL_CHECKPOINT_CONFLICT', 'Trial capture identity or transfer changed.');

const persist = (client: Transaction, scope: ControllerScope, state: State) =>
  client.execute(
    sql`UPDATE malm.attempts SET capture=${toJsonValue(state)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt} AND request_id=${scope.request_id}::uuid AND controller_id=${scope.controller_id}::uuid AND controller_epoch=${scope.controller_epoch}`,
  );

const charge = async (
  client: Transaction,
  scope: ControllerScope,
  state: State,
  bytes: number,
  operations: number,
) => {
  const reservedBytes = Math.min(state.reserved_bytes, bytes);
  const reservedOperations = Math.min(state.reserved_operations, operations);
  await ensureControllerExecutionState(client, scope);
  await client.execute(
    sql`UPDATE malm.execution_states SET reserved_bytes=reserved_bytes-${reservedBytes},reserved_operations=reserved_operations-${reservedOperations},uploaded_bytes=uploaded_bytes+${bytes},upload_operations=upload_operations+${operations},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
  );
  state.reserved_bytes -= reservedBytes;
  state.reserved_operations -= reservedOperations;
};

export const planTrialCapture = (
  pool: Database,
  scope: ControllerScope,
  value: z.infer<typeof controllerTrialCheckpointSchema>,
  stop: z.infer<typeof kubernetesStopProofSchema>,
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const manifest = controllerTrialCheckpointSchema.parse(value);
    if (!row.task_may_have_started) {
      throw conflict();
    }
    const state = trialCaptureStateSchema.parse(row.capture);
    const { hash, bytes } = canonicalJson(toJsonValue(manifest));
    if (state.sha256 === hash) {
      return state;
    }
    const proof = kubernetesStopProofSchema.parse(stop);
    const work = await controllerCaptureWork(client, scope);
    // Only the runtime renews the trial lease, so expiry marks a held attempt `unknown` while
    // its capture is still running. The fresh stop proof checked below is the hold evidence.
    if (
      state.manifest ||
      state.state !== 'reserved' ||
      !['finalizing', 'unknown'].includes(row.status) ||
      !row.launch_intent ||
      !row.pod_identity ||
      canonicalJson(toJsonValue(row.pod_identity)).hash !==
        canonicalJson(toJsonValue(proof.identity)).hash ||
      Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000 ||
      controllerScopeSchema.keyof().options.some((key) => manifest[key] !== scope[key]) ||
      manifest.release_hash !== row.launch_intent.artifact_sha256 ||
      manifest.evaluation_id !== work.evaluation_id ||
      manifest.sequence !== 1 ||
      manifest.action_revision !== work.work_request.action_revision ||
      manifest.config_sha256 !== canonicalJson(toJsonValue(work.config)).hash ||
      manifest.preparation_sha256 !== canonicalJson(toJsonValue(work.candidate)).hash ||
      manifest.input_sha256 !== work.input_manifest.sha256 ||
      !['completed', 'failed', 'cancelled', 'unknown'].includes(manifest.status) ||
      bytes.byteLength > nativeCheckpointLimits.metadata
    ) {
      throw conflict();
    }
    validateNativeFileScope(manifest, [work.selected]);
    state.manifest = manifest;
    state.sha256 = hash;
    state.stop_proof = proof;
    state.state = 'uploading';
    await persist(client, scope, state);
    await client.execute(
      sql`UPDATE malm.attempts SET capture_committed_at=clock_timestamp(),updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
    );
    return state;
  });

export const reserveTrialCaptureFile = (
  pool: Database,
  scope: ControllerScope,
  hash: string,
  index: number,
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const state = trialCaptureStateSchema.parse(row.capture);
    if (state.sha256 !== hash || !state.manifest) {
      throw conflict();
    }
    if (state.completed.some((entry) => entry.index === index)) {
      return null;
    }
    if (state.state !== 'uploading' || (state.active && state.active.expires_at > Date.now())) {
      throw conflict();
    }
    const file = state.manifest.files[index];
    if (!file) {
      throw conflict();
    }
    await charge(client, scope, state, file.bytes, 2);
    const transfer = {
      id: randomUUID(),
      kind: 'file' as const,
      index,
      expires_at: Date.now() + 180000,
    };
    state.active = transfer;
    await persist(client, scope, state);
    return { file, transfer };
  });

export const finishTrialCaptureFile = (
  pool: Database,
  scope: ControllerScope,
  hash: string,
  index: number,
  token: string,
  success: boolean,
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const state = trialCaptureStateSchema.parse(row.capture);
    if (state.sha256 !== hash) {
      throw conflict();
    }
    const completed = state.completed.find((entry) => entry.index === index);
    if (completed) {
      if (completed.transfer_id !== token) {
        throw conflict();
      }
      return state;
    }
    if (
      state.active?.id !== token ||
      state.active.kind !== 'file' ||
      state.active.index !== index
    ) {
      throw conflict();
    }
    state.active = null;
    if (success) {
      state.completed.push({ index, transfer_id: token });
    }
    await persist(client, scope, state);
    return state;
  });

export const reserveTrialCaptureVerification = (
  pool: Database,
  scope: ControllerScope,
  hash: string,
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const state = trialCaptureStateSchema.parse(row.capture);
    if (state.sha256 !== hash || !state.manifest) {
      throw conflict();
    }
    if (state.verified) {
      return null;
    }
    if (
      state.state !== 'uploading' ||
      state.completed.length !== state.manifest.files.length ||
      (state.active && state.active.expires_at > Date.now())
    ) {
      throw conflict();
    }
    await charge(
      client,
      scope,
      state,
      state.manifest.files.reduce((sum, file) => sum + file.bytes, 0) +
        nativeCheckpointLimits.metadata,
      captureVerificationOperations(state.manifest.files.length),
    );
    const transfer = {
      id: randomUUID(),
      kind: 'verify' as const,
      index: null,
      expires_at: Date.now() + 180000,
    };
    state.active = transfer;
    await persist(client, scope, state);
    const work = await controllerCaptureWork(client, scope);
    return { state, transfer, work };
  });

export const finishTrialCaptureVerification = (
  pool: Database,
  scope: ControllerScope,
  hash: string,
  token: string,
  value: z.infer<typeof checkpointReferenceSchema>,
  outcome?: z.infer<typeof controllerTrialVerdictSchema>,
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const reference = checkpointReferenceSchema.parse(value);
    const state = trialCaptureStateSchema.parse(row.capture);
    if (
      !state.manifest ||
      state.sha256 !== hash ||
      reference.sha256 !== hash ||
      reference.key !== trialCaptureKey(state.manifest, hash) ||
      reference.bytes !== canonicalJson(toJsonValue(state.manifest)).bytes.byteLength
    ) {
      throw conflict();
    }
    if (state.verified) {
      if (
        canonicalJson(toJsonValue(state.verified)).hash !==
          canonicalJson(toJsonValue(reference)).hash ||
        canonicalJson(toJsonValue(state.outcome ?? null)).hash !==
          canonicalJson(toJsonValue(outcome ?? null)).hash
      ) {
        throw conflict();
      }
      return state;
    }
    if (
      state.active?.kind !== 'verify' ||
      state.active.id !== token ||
      state.state !== 'uploading'
    ) {
      throw conflict();
    }
    state.verified = reference;
    if (outcome) {
      state.outcome = controllerTrialVerdictSchema.parse(outcome);
    }
    state.active = null;
    state.state = 'verified';
    await persist(client, scope, trialCaptureStateSchema.parse(state));
    return state;
  });

export const applyTrialCapture = (pool: Database, scope: ControllerScope, hash: string) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    if (!row.task_may_have_started) {
      throw conflict();
    }
    const state = trialCaptureStateSchema.parse(row.capture);
    if (state.sha256 !== hash || !state.manifest || !state.verified || !state.stop_proof) {
      throw conflict();
    }
    if (state.state !== 'verified' && state.state !== 'applied') {
      throw conflict();
    }
    const complete = state.manifest.attempts.every(
      (attempt) => attempt.recovery.status !== 'incomplete',
    );
    const native = state.manifest.attempts[0];
    if (!native) {
      throw conflict();
    }
    // A cancel we requested wins over every runtime-lost cause: the stop was ours.
    const cancelled = (
      await client.execute(
        sql`SELECT 1 FROM malm.executions WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid AND cancel_requested_at IS NOT NULL`,
      )
    ).rows.length;
    const status =
      !complete ||
      controllerInterruptionSchema.safeParse(row.safe_failure).success ||
      state.manifest.status === 'unknown' ||
      ['queued', 'running'].includes(native.status)
        ? cancelled
          ? 'cancelled'
          : 'unknown'
        : native.status === 'not_started'
          ? 'cancelled'
          : native.status;
    // A started attempt that ended failed keeps the cause the capture derived
    // from its task handoff. An earlier interruption cause is never replaced.
    // A finished task without its trace is named, so its review can fail visibly.
    const cause =
      native.failure ??
      (native.status === 'completed' && native.recovery.missing.includes('trace')
        ? controllerTraceMissingCause
        : undefined);
    const failure =
      ['failed', 'unknown'].includes(status) && cause
        ? controllerTrialExecutionFailureSchema.parse({
            protocol: 'trial_execution_failed_v1',
            scope,
            cause,
          })
        : undefined;
    const applying = state.state !== 'applied';
    state.state = 'applied';
    await persist(client, scope, state);
    await client.execute(
      sql`UPDATE malm.attempts SET status=${status},checkpoint=${toJsonValue(state.verified)}::jsonb,retention_state='captured',${failure ? sql`failure=COALESCE(failure,${toJsonValue(failure)}::jsonb),` : sql``}${applying ? sql`checkpoint_applied_at=clock_timestamp(),` : sql``}updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
    );
    const work = await controllerCaptureWork(client, scope);
    if (!work.prepared_image && (work.selection_manifest?.count ?? work.selection.length) === 1) {
      const head = controllerResultHeadSchema.parse({
        ...scope,
        protocol: 'controller_results_v1',
        action_revision: state.manifest.action_revision,
        sequence: state.manifest.sequence,
        status: state.manifest.status,
        manifest_sha256: hash,
        checkpoint: state.verified,
        stop_proof: state.stop_proof,
      });
      await ensureControllerExecutionState(client, scope);
      await client.execute(
        sql`UPDATE malm.execution_states SET result_head=${toJsonValue(head)}::jsonb,checkpoint=${toJsonValue(state.verified)}::jsonb,last_event_seq=${state.manifest.sequence},last_event_sha256=${hash},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
      );
    }
    return state;
  });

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

/** Release only after durable capture acknowledgement and observed PVC/PV absence. */
export const releaseCapturedTrial = (
  pool: Database,
  scope: ControllerScope,
  value: z.infer<typeof kubernetesReleaseProofSchema>,
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const proof = kubernetesReleaseProofSchema.parse(value);
    const state = trialCaptureStateSchema.parse(row.capture);
    if (
      state.state !== 'applied' ||
      !state.verified ||
      state.sha256 !== proof.acknowledgement_sha256 ||
      state.verified.sha256 !== proof.acknowledgement_sha256 ||
      row.retention_state !== 'captured' ||
      !row.pod_identity ||
      !row.checkpoint ||
      canonicalJson(toJsonValue(row.checkpoint)).hash !==
        canonicalJson(toJsonValue(state.verified)).hash ||
      canonicalJson(toJsonValue(row.pod_identity)).hash !==
        canonicalJson(toJsonValue(proof.identity)).hash ||
      Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000
    ) {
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
    const status = counts.held
      ? counts.cancel_requested
        ? 'stopping'
        : 'running'
      : !counts.report_ready
        ? 'finalizing'
        : counts.unknown || counts.report_status === 'unknown'
          ? counts.cancel_requested
            ? 'cancelled'
            : 'unknown'
          : counts.failed || counts.report_status === 'failed'
            ? 'failed'
            : counts.cancelled || counts.report_status === 'cancelled'
              ? 'cancelled'
              : 'completed';
    await client.execute(
      sql`UPDATE malm.executions SET status=${status},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
    return { capture: state, status };
  });
