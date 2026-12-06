import { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerTrialCheckpointSchema,
  checkpointReferenceSchema,
  sha256Schema,
  kubernetesStopProofSchema,
  kubernetesReleaseProofSchema,
  trialPodIdentitySchema,
  trialRetentionStateSchema,
  executionStatusSchema,
  controllerTrialVerdictSchema,
} from '@malm/eval-contracts';

export const trialCaptureStateSchema = z
  .object({
    protocol: z.literal('trial_capture_state_v1'),
    state: z.enum(['reserved', 'uploading', 'verified', 'applied']),
    reserved_bytes: z.number().int().nonnegative(),
    reserved_operations: z.number().int().nonnegative(),
    manifest: controllerTrialCheckpointSchema.nullable(),
    sha256: sha256Schema.nullable(),
    completed: z
      .array(z.object({ index: z.number().int().min(0).max(127), transfer_id: z.uuid() }).strict())
      .max(128),
    active: z
      .object({
        id: z.uuid(),
        kind: z.enum(['file', 'verify']),
        index: z.number().int().min(0).max(127).nullable(),
        expires_at: z.number().int().positive(),
      })
      .strict()
      .nullable(),
    verified: checkpointReferenceSchema.nullable(),
    outcome: controllerTrialVerdictSchema.optional(),
    stop_proof: kubernetesStopProofSchema.nullable(),
    release_proof: kubernetesReleaseProofSchema.nullable().default(null),
    release_receipt_pending: z.boolean().optional(),
  })
  .strict()
  .superRefine((state, context) => {
    const manifest = state.manifest;
    const indices = state.completed.map((entry) => entry.index);
    if (
      new Set(indices).size !== indices.length ||
      Boolean(state.manifest) !== Boolean(state.sha256) ||
      (manifest &&
        (canonicalJson(toJsonValue(manifest)).hash !== state.sha256 ||
          !state.stop_proof ||
          indices.some((index) => index >= manifest.files.length))) ||
      (!state.manifest &&
        (state.completed.length > 0 ||
          state.active !== null ||
          state.verified !== null ||
          state.stop_proof !== null)) ||
      (state.state === 'reserved' && state.manifest !== null) ||
      (state.state !== 'reserved' && state.manifest === null) ||
      (['verified', 'applied'].includes(state.state) &&
        (!state.verified || state.active !== null)) ||
      (state.verified && state.verified.sha256 !== state.sha256) ||
      (state.outcome &&
        (!state.verified ||
          state.outcome.manifest_sha256 !== state.sha256 ||
          state.outcome.trial_id !== manifest?.trial_id ||
          state.outcome.attempt !== manifest.attempt ||
          state.outcome.grade_sha256 !==
            (manifest.files.find((file) => file.path === manifest.attempts[0]?.grade)?.sha256 ??
              null))) ||
      (state.active && (state.active.kind === 'file') !== (state.active.index !== null)) ||
      (state.release_proof && state.release_proof.acknowledgement_sha256 !== state.sha256) ||
      (state.release_receipt_pending && !state.release_proof)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Trial capture progress, inventory and acknowledgement must agree.',
      });
    }
  });

export const trialReleaseReceiptRowSchema = z.object({
  capture: trialCaptureStateSchema,
  checkpoint: checkpointReferenceSchema.nullable(),
  pod_identity: trialPodIdentitySchema.nullable(),
  retention_state: trialRetentionStateSchema,
  status: executionStatusSchema,
});
export const trialReleaseAggregateSchema = z.object({
  held: z.coerce.number().int().nonnegative(),
  failed: z.coerce.number().int().nonnegative(),
  cancelled: z.coerce.number().int().nonnegative(),
  unknown: z.coerce.number().int().nonnegative(),
  report_ready: z.boolean(),
  cancel_requested: z.boolean(),
  report_status: z.enum(['completed', 'failed', 'cancelled', 'unknown']).nullable(),
});
