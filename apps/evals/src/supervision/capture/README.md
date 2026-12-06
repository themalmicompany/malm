# Trial checkpoint collection

This folder collects a trial's saved evidence into a sealed checkpoint. The Kubernetes controller
calls `collectTrialCheckpoint(input)` through `dist/trial-capture.js` for one owned attempt. The
collector cannot launch agents and gets no database or object-storage credentials. Its input
schema is `Collection` in [`capture.schema.ts`](capture.schema.ts); the code is in
[`collect.ts`](collect.ts).

The trusted backend then moves the sealed spool into a root-owned vault and uploads it with a hash
check. Disk release needs a fresh SQL acknowledgement, confirmed termination and the original
storage identities. Incomplete evidence stays visible and held.

What a checkpoint holds and guarantees:

- The report's pinned grade, the full grading source closure, independent review inputs and
  outputs, and selected task, debrief and diagnostic files.
- A `recovery.json` per started attempt. Missing evidence gives `recovery.status: incomplete` with
  a list of missing parts; nothing is invented.
- Exact native bytes and paths. Hash mismatches, missing required sources, symlinks, unsafe paths
  or exceeded limits reject the whole checkpoint. Limits live in
  [`capture/limits.ts`](../../../../../packages/eval-contracts/src/platform/capture/limits.ts).
- No raw auth files, environment files, caches or whole session trees. A file that matches a known
  secret is left out, or rejects the checkpoint if grading needs it.
- `redaction_checked: true` only when every retained byte passed the known-secret scan. This does
  not detect unknown credentials or replace publication review.
- Spool files are fsynced, sealed read-only and published under a fresh name. An existing spool is
  never replaced. A checkpoint does not authorize deletion.

Collection is Linux only. The end-to-end test is
[`tests/kubernetes/controller-capture.integration.test.ts`](../../../../../tests/kubernetes/controller-capture.integration.test.ts),
which needs the Postgres variables listed in [CONTRIBUTING.md](../../../../../CONTRIBUTING.md#testing).
