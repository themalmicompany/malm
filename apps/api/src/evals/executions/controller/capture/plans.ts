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
  controllerTrialVerdictSchema,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import type { z } from 'zod';
import { withControllerAttempt } from '../ownership.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';
import type { controllerAttemptRowSchema } from '../ownership.schema.ts';
import { controllerCaptureWork } from './work.ts';
import type { controllerCaptureWorkSchema } from './work.schema.ts';
import { trialCaptureStateSchema } from './trial-capture.schema.ts';
import { captureVerificationOperations } from '../../../execution-workers/evidence/quota/profile.ts';
import { validateNativeFileScope } from '../../../execution-workers/evidence/allocation.ts';
import { trialCaptureKey } from './verify.ts';

type State = z.infer<typeof trialCaptureStateSchema>;
type AttemptRow = z.infer<typeof controllerAttemptRowSchema>;
type Manifest = z.infer<typeof controllerTrialCheckpointSchema>;
type StopProof = z.infer<typeof kubernetesStopProofSchema>;
type CaptureWork = z.infer<typeof controllerCaptureWorkSchema>;
type Reference = z.infer<typeof checkpointReferenceSchema>;
type Verdict = z.infer<typeof controllerTrialVerdictSchema>;
export const conflict = () =>
  new ApiError(409, 'TRIAL_CHECKPOINT_CONFLICT', 'Trial capture identity or transfer changed.');

export const persist = (client: Transaction, scope: ControllerScope, state: State) =>
  client.execute(
    sql`UPDATE malm.attempts SET capture=${toJsonValue(state)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt} AND request_id=${scope.request_id}::uuid AND controller_id=${scope.controller_id}::uuid AND controller_epoch=${scope.controller_epoch}`,
  );

const charge = async (
  client: Transaction,
  scope: ControllerScope,
  charged: { state: State; bytes: number; operations: number },
) => {
  const { state, bytes, operations } = charged;
  const reservedBytes = Math.min(state.reserved_bytes, bytes);
  const reservedOperations = Math.min(state.reserved_operations, operations);
  await ensureControllerExecutionState(client, scope);
  await client.execute(
    sql`UPDATE malm.execution_states SET reserved_bytes=reserved_bytes-${reservedBytes},reserved_operations=reserved_operations-${reservedOperations},uploaded_bytes=uploaded_bytes+${bytes},upload_operations=upload_operations+${operations},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
  );
  state.reserved_bytes -= reservedBytes;
  state.reserved_operations -= reservedOperations;
};

/** True unless the attempt holds a reserved capture for the pod the fresh stop proof names. */
const captureHoldDiffers = (state: State, row: AttemptRow, proof: StopProof) =>
  state.manifest ||
  state.state !== 'reserved' ||
  !['finalizing', 'unknown'].includes(row.status) ||
  !row.launch_intent ||
  !row.pod_identity ||
  canonicalJson(toJsonValue(row.pod_identity)).hash !==
    canonicalJson(toJsonValue(proof.identity)).hash ||
  Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000;

const manifestAttemptDiffers = (manifest: Manifest, scope: ControllerScope, row: AttemptRow) =>
  controllerScopeSchema.keyof().options.some((key) => manifest[key] !== scope[key]) ||
  manifest.release_hash !== row.launch_intent?.artifact_sha256 ||
  manifest.sequence !== 1 ||
  !['completed', 'failed', 'cancelled', 'unknown'].includes(manifest.status);

const manifestWorkDiffers = (manifest: Manifest, work: CaptureWork) =>
  manifest.evaluation_id !== work.evaluation_id ||
  manifest.action_revision !== work.work_request.action_revision ||
  manifest.config_sha256 !== canonicalJson(toJsonValue(work.config)).hash ||
  manifest.preparation_sha256 !== canonicalJson(toJsonValue(work.candidate)).hash ||
  manifest.input_sha256 !== work.input_manifest.sha256;

export const planTrialCapture = (
  pool: Database,
  scope: ControllerScope,
  capture: { manifest: Manifest; stop: StopProof },
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const { stop } = capture;
    const manifest = controllerTrialCheckpointSchema.parse(capture.manifest);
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
      captureHoldDiffers(state, row, proof) ||
      manifestAttemptDiffers(manifest, scope, row) ||
      manifestWorkDiffers(manifest, work) ||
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
  reservation: { hash: string; index: number },
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const { hash, index } = reservation;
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
    await charge(client, scope, { state, bytes: file.bytes, operations: 2 });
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

const activeFileTransferDiffers = (state: State, token: string, index: number) =>
  state.active?.id !== token || state.active.kind !== 'file' || state.active.index !== index;

export const finishTrialCaptureFile = (
  pool: Database,
  scope: ControllerScope,
  transfer: { hash: string; index: number; token: string; success: boolean },
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const { hash, index, token, success } = transfer;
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
    if (activeFileTransferDiffers(state, token, index)) {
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
    await charge(client, scope, {
      state,
      bytes:
        state.manifest.files.reduce((sum, file) => sum + file.bytes, 0) +
        nativeCheckpointLimits.metadata,
      operations: captureVerificationOperations(state.manifest.files.length),
    });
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

const verificationReferenceDiffers = (state: State, hash: string, reference: Reference) =>
  !state.manifest ||
  state.sha256 !== hash ||
  reference.sha256 !== hash ||
  reference.key !== trialCaptureKey(state.manifest, hash) ||
  reference.bytes !== canonicalJson(toJsonValue(state.manifest)).bytes.byteLength;

const verifiedOutcomeDiffers = (state: State, reference: Reference, outcome?: Verdict) =>
  canonicalJson(toJsonValue(state.verified)).hash !== canonicalJson(toJsonValue(reference)).hash ||
  canonicalJson(toJsonValue(state.outcome ?? null)).hash !==
    canonicalJson(toJsonValue(outcome ?? null)).hash;

const activeVerificationDiffers = (state: State, token: string) =>
  state.active?.kind !== 'verify' || state.active.id !== token || state.state !== 'uploading';

export const finishTrialCaptureVerification = (
  pool: Database,
  scope: ControllerScope,
  verification: {
    hash: string;
    token: string;
    reference: Reference;
    outcome?: Verdict | undefined;
  },
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const { hash, token, outcome } = verification;
    const reference = checkpointReferenceSchema.parse(verification.reference);
    const state = trialCaptureStateSchema.parse(row.capture);
    if (verificationReferenceDiffers(state, hash, reference)) {
      throw conflict();
    }
    if (state.verified) {
      if (verifiedOutcomeDiffers(state, reference, outcome)) {
        throw conflict();
      }
      return state;
    }
    if (activeVerificationDiffers(state, token)) {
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
