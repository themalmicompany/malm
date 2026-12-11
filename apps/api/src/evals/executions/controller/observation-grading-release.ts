import type { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { Database } from '../../../database/connection.ts';
import { readTrialReleaseReceipt } from './capture/receipts.ts';
import type { controllerReleaseReceiptSchema } from './capture/capture.schema.ts';
import type { readSealedObservationPair } from './observation-phase.ts';

export type ReleaseReceipt = z.infer<typeof controllerReleaseReceiptSchema>;

type CommittedRelease = NonNullable<Awaited<ReturnType<typeof readTrialReleaseReceipt>>>;

type SealedPair = NonNullable<Awaited<ReturnType<typeof readSealedObservationPair>>>;

export const assertReleasedTrial = (
  released: ReleaseReceipt,
  input: {
    scope: { org_id: string; execution_id: string };
    trial: { trial_id: string; attempt: number };
  },
) => {
  if (
    released.scope.org_id !== input.scope.org_id ||
    released.scope.execution_id !== input.scope.execution_id ||
    released.scope.trial_id !== input.trial.trial_id ||
    released.scope.attempt !== input.trial.attempt
  ) {
    throw new Error('Saved observation release belongs to another trial.');
  }
};

export const committedReleaseArtifact = async (pool: Database, released: ReleaseReceipt) => {
  const committed = await readTrialReleaseReceipt(pool, released.scope);
  if (!committed) {
    throw new Error('Saved observation has no committed release.');
  }
  // FOUND-71 sealed every receipt with the trial-time runtime, which the committed
  // capture records as `manifest.release_hash`. A controller deploy between the trial and
  // this grade changes the current runtime, never the sealed artifact.
  const artifact_sha256 = committed.capture.manifest?.release_hash;
  if (!artifact_sha256) {
    throw new Error('Saved observation has no committed release artifact.');
  }
  return { committed, artifact_sha256 };
};

const capturedByRelease = (after: SealedPair['after'], committed: CommittedRelease) =>
  after.capture_sha256 === committed.capture.sha256 &&
  after.capture_sha256 === committed.proof.acknowledgement_sha256 &&
  after.release_acknowledgement_sha256 === committed.proof.acknowledgement_sha256 &&
  after.released_at === committed.proof.observed_at;

export const assertBoundToRelease = (after: SealedPair['after'], committed: CommittedRelease) => {
  const stop = committed.capture.stop_proof;
  if (
    !stop ||
    !capturedByRelease(after, committed) ||
    after.stop_proof_sha256 !== canonicalJson(toJsonValue(stop)).hash ||
    after.pod_identity_sha256 !== canonicalJson(toJsonValue(committed.proof.identity)).hash ||
    after.stopped_at !== stop.observed_at
  ) {
    throw new Error('Saved observation is not bound to the committed release.');
  }
};
