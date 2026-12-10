/** A verified, released capture: the shape that opens an automatic review. */
export const releasedCheckpoint = {
  key: 'fixture/capture.json',
  bytes: 256,
  sha256: 'e'.repeat(64),
};
export const releasedCapture = {
  protocol: 'trial_capture_state_v1',
  release_receipt_pending: false,
  verified: releasedCheckpoint,
  manifest: {
    redaction_checked: true,
    attempts: [{ judge_state: { path: 'judge/state.json', sha256: 'f'.repeat(64) } }],
  },
};
