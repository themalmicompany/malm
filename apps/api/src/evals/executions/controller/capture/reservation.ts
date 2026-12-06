import { trialCaptureStateSchema } from './trial-capture.schema.ts';

export const initialTrialCapture = () =>
  trialCaptureStateSchema.parse({
    protocol: 'trial_capture_state_v1',
    state: 'reserved',
    reserved_bytes: 0,
    reserved_operations: 0,
    manifest: null,
    sha256: null,
    completed: [],
    active: null,
    verified: null,
    stop_proof: null,
    release_proof: null,
  });
