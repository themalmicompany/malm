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

const trialCaptureStateShape = z
  .object({
    protocol: z.literal('trial_capture_state_v1'),
    state: z.enum(['reserved', 'uploading', 'verified', 'applied']),
    reserved_bytes: z.number().int().nonnegative(),
    reserved_operations: z.number().int().nonnegative(),
    manifest: controllerTrialCheckpointSchema.nullable(),
    sha256: sha256Schema.nullable(),
    // The manifest bounds file indices; the refinement below checks them against it.
    completed: z.array(
      z.object({ index: z.number().int().min(0), transfer_id: z.uuid() }).strict(),
    ),
    active: z
      .object({
        id: z.uuid(),
        kind: z.enum(['file', 'verify']),
        index: z.number().int().min(0).nullable(),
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
  .strict();
type TrialCaptureState = z.infer<typeof trialCaptureStateShape>;

/** Completed transfers are unique files of the sealed manifest. */
const inventoryDisagrees = (state: TrialCaptureState) => {
  const { manifest } = state;
  const indices = state.completed.map((entry) => entry.index);
  return (
    new Set(indices).size !== indices.length ||
    Boolean(manifest) !== Boolean(state.sha256) ||
    (manifest !== null &&
      (canonicalJson(toJsonValue(manifest)).hash !== state.sha256 ||
        !state.stop_proof ||
        indices.some((index) => index >= manifest.files.length)))
  );
};

/** No transfer, verification or stop proof exists before the manifest is sealed. */
const progressBeforeSeal = (state: TrialCaptureState) =>
  !state.manifest &&
  (state.completed.length > 0 ||
    state.active !== null ||
    state.verified !== null ||
    state.stop_proof !== null);

const progressDisagrees = (state: TrialCaptureState) =>
  (state.state === 'reserved') !== (state.manifest === null) ||
  (['verified', 'applied'].includes(state.state) && (!state.verified || state.active !== null)) ||
  (state.verified && state.verified.sha256 !== state.sha256) ||
  (state.active && (state.active.kind === 'file') !== (state.active.index !== null));

const gradeSha256 = (manifest: NonNullable<TrialCaptureState['manifest']>) =>
  manifest.files.find((file) => file.path === manifest.attempts[0]?.grade)?.sha256 ?? null;

const outcomeDisagrees = ({ outcome, manifest, verified, sha256 }: TrialCaptureState) =>
  outcome &&
  (!verified ||
    outcome.manifest_sha256 !== sha256 ||
    outcome.trial_id !== manifest?.trial_id ||
    outcome.attempt !== manifest.attempt ||
    outcome.grade_sha256 !== gradeSha256(manifest));

const releaseDisagrees = (state: TrialCaptureState) =>
  (state.release_proof && state.release_proof.acknowledgement_sha256 !== state.sha256) ||
  (state.release_receipt_pending && !state.release_proof);

export const trialCaptureStateSchema = trialCaptureStateShape.superRefine((state, context) => {
  if (
    inventoryDisagrees(state) ||
    progressBeforeSeal(state) ||
    progressDisagrees(state) ||
    outcomeDisagrees(state) ||
    releaseDisagrees(state)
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
