import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { LinearObservationReceipt } from '@malm/eval-contracts';
import type { LinearObservationStopBinding } from './observation.ts';
import { matches } from './observation-phase.ts';

/** The committed release fields the final read binds to; a superset is accepted. */
export type ControllerTrialRelease = {
  capture: {
    release_receipt_pending?: boolean | undefined;
    manifest: {
      release_hash: string;
      config_sha256: string;
      input_sha256: string;
    } | null;
    sha256: string | null;
    stop_proof: { identity: object; observed_at: string } | null;
  };
  proof: {
    acknowledgement_sha256: string;
    identity: object;
    observed_at: string;
  };
  status: string;
};

const manifestDiffersFromBaseline = (
  manifest: NonNullable<ControllerTrialRelease['capture']['manifest']>,
  sealed: LinearObservationReceipt,
) =>
  manifest.release_hash !== sealed.artifact_sha256 ||
  manifest.config_sha256 !== sealed.config_sha256 ||
  manifest.input_sha256 !== sealed.source_sha256;

/** The committed stop and release proof the final read binds to, or undefined on a mismatch. */
export const releaseBinding = (
  released: ControllerTrialRelease,
  sealed: LinearObservationReceipt,
): LinearObservationStopBinding | undefined => {
  const { capture, proof } = released;
  const manifest = capture.manifest;
  const stop = capture.stop_proof;
  if (
    !manifest ||
    !capture.sha256 ||
    !stop ||
    !matches(stop.identity, proof.identity) ||
    proof.acknowledgement_sha256 !== capture.sha256 ||
    Date.parse(stop.observed_at) > Date.parse(proof.observed_at) ||
    manifestDiffersFromBaseline(manifest, sealed)
  ) {
    return undefined;
  }
  return {
    capture_sha256: capture.sha256,
    stop_proof_sha256: canonicalJson(toJsonValue(stop)).hash,
    pod_identity_sha256: canonicalJson(toJsonValue(proof.identity)).hash,
    release_acknowledgement_sha256: proof.acknowledgement_sha256,
    stopped_at: stop.observed_at,
    released_at: proof.observed_at,
  };
};
