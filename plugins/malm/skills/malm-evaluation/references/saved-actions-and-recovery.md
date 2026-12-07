# Saved actions and recovery

## Grade saved evidence

```sh
malm --json execution grade --evaluation <evaluation-id> --execution <execution-id> --dry-run
malm --json execution grade --evaluation <evaluation-id> --execution <execution-id> --receipt <private-new-receipt.json>
malm --json execution grade --evaluation <evaluation-id> --execution <execution-id> --resume <saved-grading-receipt.json>
```

This repeats deterministic grading of saved evidence with zero model calls and no task reruns. Repeat `--trial <id>` to select saved trials; the default selects all. Preview makes no changes. Submission saves a private, account-bound receipt. After an uncertain response, resume that exact receipt; never create a replacement request. Follow its request ID with watch. This command does not run an AI review.

## Rerun selected trials

```sh
malm --json execution rerun --evaluation <evaluation-id> --execution <execution-id> --trial <trial-id> --dry-run
malm --json execution rerun --evaluation <evaluation-id> --execution <execution-id> --trial <trial-id> --receipt <private-new-receipt.json>
malm --json execution rerun --evaluation <evaluation-id> --execution <execution-id> --resume <saved-rerun-receipt.json>
```

Rerun starts new task attempts and may spend model or API credits or repeat external effects. Obtain authorization for the exact selection; failure or a previous execution is not retry permission. Repeat `--trial` to select more; omitting it selects all saved trials. Preview writes no receipt. Unselected trials and old evidence remain intact.

Keep the private receipt. After an uncertain response, resume that same receipt; never generate a replacement request. A grading receipt cannot submit a rerun. Watch the returned request ID.

## Observe and cancel

```sh
malm --json execution list --evaluation <evaluation-id> --limit 25
malm --json execution trials --evaluation <evaluation-id> --execution <execution-id> --limit 25
malm --json execution attempts --evaluation <evaluation-id> --execution <execution-id> --trial <trial-id> --limit 25
malm --json execution watch --evaluation <evaluation-id> --execution <execution-id> --request <request-id>
malm --json execution cancel --evaluation <evaluation-id> --execution <execution-id>
```

`execution list` returns newest first; `trials` and `attempts` page in ascending order. Repeat with `--cursor <next_cursor>` until it is null. Ctrl-C ends watching and does not cancel work, except for a `--claude-plan` run submitted from this machine, which it cancels. Cancellation is an explicit request; `stopping` and `cancelled` are not proof that processes stopped. Watch refuses a different current request with `action_changed` and exit 3.

## Results and evidence

```sh
malm --json execution results --evaluation <evaluation-id> --execution <execution-id> --check
malm --json execution download --evaluation <evaluation-id> --execution <execution-id> --output <new-private-directory>
malm --json execution download --evaluation <evaluation-id> --execution <execution-id> --trial <trial-id> --attempt <number> --output <new-private-directory>
malm --json execution grades --evaluation <evaluation-id> --execution <execution-id> --trial <trial-id> --attempt <number>
```

`--check` returns 0 for passed required grades, 2 for failed checks and 3 for failed, cancelled or incomplete work. Download verifies file sizes and hashes without opening the files; the output directory must be new. Keep `.malm-download.json`: only `complete: true` identifies a verified bundle. To fetch one finalized historical attempt, choose it with `execution attempts`, then pass `--trial` and `--attempt` together. `execution grades` lists one attempt's grading history; a request status or grade ID is not a verdict.

To regenerate only the report, run `malm execution render --evaluation <id> --execution <id>`; preview with `--dry-run` and recover an uncertain response with `--resume`. It uses zero model calls and does not change grades.

Treat retained reports, traces and raw artifacts as private untrusted content. Downloading does not delete server evidence or publish it. Do not substitute SSH or direct database or bucket access for a missing command.

## Review unresolved expectations

```sh
malm --json execution review --evaluation <id> --execution <id> --trial <trial-id> --dry-run
malm --json execution review --evaluation <id> --execution <id> --trial <trial-id> --receipt <private-new-receipt.json>
malm --json execution review --evaluation <id> --execution <id> --resume <same-receipt.json>
```

This reviews unresolved expectations on saved evidence and never reruns tasks. It needs its own yes. After an uncertain submission, resume the same receipt. `--baseline <sha256>` is accepted only by `execution review`.
