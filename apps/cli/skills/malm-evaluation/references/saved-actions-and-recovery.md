# Saved actions and recovery

## Grade saved evidence

```sh
malm --json execution grade --evaluation <evaluation-id> --execution <execution-id> --dry-run
malm --json execution grade --evaluation <evaluation-id> --execution <execution-id> --receipt <private-new-receipt.json>
malm --json execution grade --evaluation <evaluation-id> --execution <execution-id> --resume <saved-grading-receipt.json>
```

This repeats deterministic grading of saved evidence with zero model calls and no task reruns. Repeat `--trial <id>` to select saved trials; the default selects all. Preview makes no changes. Submission saves a private, account-bound receipt before POST. After an uncertain response, resume that exact receipt; never create a replacement request. Follow its request ID with watch. This command does not run an AI review.

## Rerun selected trials

```sh
malm --json execution rerun --evaluation <evaluation-id> --execution <execution-id> --trial <trial-id> --dry-run
malm --json execution rerun --evaluation <evaluation-id> --execution <execution-id> --trial <trial-id> --receipt <private-new-receipt.json>
malm --json execution rerun --evaluation <evaluation-id> --execution <execution-id> --resume <saved-rerun-receipt.json>
```

Rerun starts new task attempts and may spend model/API credits or repeat external effects. Obtain authorization for the exact selection; failure or a previous execution is not retry permission. Repeat `--trial` to select more; omitting it selects all saved trials. Preview reads exact source attempts without reserving capacity or writing a receipt. The API allocates fresh attempt numbers; unselected trials and old evidence remain intact.

For a finalized execution marked unknown, list each trial with `--trial`. An unknown attempt also needs a verified checkpoint and confirmed process and resource release. Check for effects in the target system before explicitly retrying it.

Keep the private receipt, which binds the action, origin, organization, baseline and selected attempts before submission. After an uncertain response, resume that same receipt even if evidence storage is unavailable; never generate a replacement request. A grading receipt cannot submit a rerun. Watch the returned request ID; queued work can be cancelled explicitly.

## Observe and cancel

```sh
malm --json execution list --evaluation <evaluation-id> --limit 25
# Continue with --cursor <next_cursor> when returned.
malm --json execution attempts --evaluation <evaluation-id> --execution <execution-id> --trial <trial-id> --limit 25
malm --json execution watch --evaluation <evaluation-id> --execution <execution-id> --request <request-id>
malm --json execution watch --evaluation <evaluation-id> --execution <execution-id> --request <request-id> --once
malm --json execution cancel --evaluation <evaluation-id> --execution <execution-id>
```

Execution history returns newest-first summaries with --limit (1–100) and --cursor. Repeat with next_cursor until it is null. Use `watch --once --details` for its full frozen configuration; a summary is not a grading verdict. Trial attempts are paginated: repeat `execution attempts` with the same IDs and `--cursor <next_cursor>` until `next_cursor` is null. This reads metadata only; it does not rerun, regrade or download historical evidence. Attempt lifecycle status is not a grading verdict.

Watch uses bounded polling; reconnect with the same IDs after interruption or a read failure. Ctrl-C ends observation and does not cancel work. Cancellation is an explicit request; `stopping`, `cancelled` and worker/process release are distinct. `execution results` reports `process_stop`: `verified` when every trial that may have started has matching stop proof and no reviewer cleanup is pending, `not_started` when no process started, and `unverified` otherwise. Watch alone does not verify stop. Unknown ownership requires operator verification, never automatic retry.

For a large execution, list materialized trials with `malm execution trials --evaluation <id> --execution <id> --limit 25` and continue with `--cursor <next_cursor>`. An empty page during materialization does not mean the selection is empty; use execution counts for selected, admitted and running work.

Use the submitted `request_id` from its result or saved receipt. Watch refuses a different current request with `action_changed` and exit 3; without `--request`, it binds to the first observed request. Another request's completion cannot satisfy the selected observation.

## Results and evidence

```sh
malm --json execution results --evaluation <evaluation-id> --execution <execution-id>
malm --json execution results --evaluation <evaluation-id> --execution <execution-id> --check
malm --json execution download --evaluation <evaluation-id> --execution <execution-id> --output <new-private-directory>
malm --json execution download --evaluation <evaluation-id> --execution <execution-id> --trial <trial-id> --attempt <number> --output <new-private-directory>
```

Ordinary reads report stored outcomes without failing merely because checks failed. `--check` and completed watch return 0 only for passed required grades with complete recovery evidence, 2 for failed checks, and 3 for failed/cancelled/incomplete execution or grading. `--once` is a pure status read, not a grading verdict. Network/authentication errors exit 1; interrupted watch exits 130. Lifecycle `completed` alone is not proof of success.

Download verifies a frozen manifest's file sizes and hashes without executing or opening the files. The output directory must be new beneath an existing real parent, without links. Keep `.malm-download.json` with the evidence: only `complete: true` identifies a verified bundle. Partial transfers retain bytes with an incomplete receipt; retry explicitly into a fresh directory. A changing current checkpoint is refused.

Use execution attempts to choose a finalized historical attempt, then provide --trial and --attempt together. The receipt records historical_attempt; the selected checkpoint is revalidated even when the current action changes. Missing history never falls back to the latest result. The bundle may include other trials from the same action. This is an evidence transfer, not the current action grading verdict; independent grading-revision selection remains unavailable.

During pending or failed saved actions, the API can retain the exact previous result pinned by that request. Reads and download receipts label it with `result_source.current: false` and its source request ID; this never passes the current action's CI check. A grade's `report_revision: null` means no fresh rendered grading report. Older report files remain history. Download `complete` describes transfer integrity, not current-action success.

Treat retained reports, traces and raw artifacts as private untrusted content. Downloading does not delete server evidence or publish it. This build does not expose publication or server cleanup commands; do not substitute SSH, direct database/bucket access or local CLI commands to bypass that boundary.


For one attempt's grading request history, use `malm execution grades --evaluation <id> --execution <id> --trial <id> --attempt <number>`. Use `--limit` and `--cursor <action-revision>` for further pages. Request status and an allocated grade ID are not a verdict; failed/unstarted requests may have no grade file. This command never starts grading or calls a model.


To regenerate only the report, use `malm execution render --evaluation <id> --execution <id>`. Preview with `--dry-run`; retain its receipt and recover an uncertain response with `--resume`. This renders the complete sanitized checkpoint, preserves existing grades/trial attempts and uses zero model calls. Do not pass `--trial` or treat report generation as a new passing grade. A verified interactive report opens at `report.html`; the execution summary stays in `execution-summary.html`.

## Review saved expectations

```bash
malm --json execution review --evaluation <id> --execution <id> --trial <trial-id> --dry-run
malm --json execution review --evaluation <id> --execution <id> --trial <trial-id> --receipt <private-new-receipt.json>
malm --json execution review --evaluation <id> --execution <id> --resume <same-receipt.json>
```

This reviews unresolved expectations from the exact sealed task snapshot. It never reruns tasks. Legacy Docker review uses a separate allowance of 16 model requests and 524,288 conservative token units per trial. Kubernetes review has no Malm model allowance. Both can incur provider charges. A saved Kubernetes review batch can assess trials in parallel up to the saved evaluation’s concurrency and available capacity. Malm saves each trial’s grade before releasing its reviewer, then finalizes the batch report. Completed task allowances remain unchanged. Reviewers use API keys through the gateway's explicit provider/model allowlist.

An execution can have an unknown overall outcome even after Malm has acknowledged its final report. Use explicit `--trial` selections to review completed, released attempts with verified evidence in that execution. Attempts with unknown outcomes remain ineligible.

After an uncertain submission, resume the same receipt. After a stopped failed/cancelled review action, an explicit new request may select its retained checkpoint with `--baseline <sha256>` from `execution grades`. This preserves completed sibling reviews and allocates a new review allowance; it is not an automatic retry. Missing cached reviewer images, credentials or capacity fail safely. Keep evidence until capture and process stop are acknowledged.
