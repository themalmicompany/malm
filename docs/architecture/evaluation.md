# Evaluation

Malm measures how well agents use an interface (a CLI, an MCP server or a
plugin) to complete realistic scenarios. This page follows one evaluation
through the code.

## `eval.json`

The schema lives in `packages/eval-contracts/src/config/` (`eval-config.schema.ts`
and its neighbours).

| Field | Meaning |
| --- | --- |
| `interface` | `cli`, `mcp-stdio`, `mcp-http` or `plugin`, with a `source` (npm, PyPI, Go, Cargo, local, download or git repository) except for `mcp-http`. |
| `agents[]` | `kind` `claude`, `codex` or `opencode`, a `model` and its auth. Each kind and model pair appears once. |
| `scenarios[]` | `id`, `prompt`, optional `preparation`, and at least one requirement or expectation. |
| `requirements[]` | Deterministic rules on what the agent did: `cli`, `mcp`, `tool`, `file`, `call-limit`, `sequence`. |
| `expectations[]` | `{ id, text }` statements an AI review decides after the trial. |
| `env` | Values from the caller's environment or from a [connection](customer-connections.md). |
| `settings` | `repetitions` and `concurrency` (default 1). |

Malm assigns the `evaluation_id` and keeps it in `.malm/eval.lock.json`, not in
`eval.json`.

One **execution** runs every scenario × agent × repetition as a **trial**. A
retry of a trial is a new **attempt** with the same trial ID.

## Lifecycle

1. **Submit.** `malm eval execute` uploads the inputs and calls the API, which
   stores a queued execution. See [API](api.md).
2. **Claim.** The controller (`apps/api/src/evals/executions/controller/main.ts`)
   polls Postgres and claims work through
   `apps/api/src/evals/executions/controller/`.
3. **Prepare.** `controller/preparation/` starts a preparation pod.
   `apps/evals/src/preparation/` installs or builds the interface into an image
   and checks that it is ready.
4. **Run trials.** `controller/runtime.ts` places a child pod per attempt. The
   child (`apps/evals/src/execution/`) uses Harbor to start the trial pod, where
   the agent adapter (`apps/evals/src/agents/`) runs the agent on the scenario.
   Proxies record every CLI and MCP call.
5. **Capture.** `controller/capture/` saves one immutable copy of the evidence
   to object storage and records it in `attempts`.
6. **Grade.** `apps/evals/src/grading/grade-trial.ts` applies each requirement.
   A verdict is `pass`, `fail`, `ungradable` or `error`.
7. **Review.** `controller/reviews.ts` schedules reviewer pods
   (`controller/reviewers/`, `apps/evals/src/review/`) that decide each
   expectation from the evidence.
8. **Report.** `controller/report/` renders the report from stored results
   (`apps/evals/src/results/`); it never runs trial code or calls a model.
9. **Analysis (optional).** `malm analysis start` asks a model for a
   report-level summary (`apps/api/src/evals/analysis/`).

## Saved actions

`malm execution grade|review|rerun` act on a finished execution
(`controller/saved/`). Grade and review reuse the captured evidence and never
re-run the agent. Rerun runs only the selected trials, as new attempts.

## Models

Trials never hold model provider keys. Each trial gets a short-lived grant for
the model gateway (`apps/api/src/evals/model-gateway`,
`apps/api/src/evals/model-gateway/`), which checks the organization's
policy and budget, forwards the call and records it in `model_calls`.

## Recovery

`controller/recovery.ts` recovers only the resource an attempt recorded and
never restarts the agent's work. `controller/release.ts` pins the sealed
runtime, so an upgrade never changes the code behind existing evidence.

## Where data lands

Postgres holds evaluations, executions, attempts, trial actions (grades,
reviews, reports) and analyses. Object storage holds inputs, evidence, reports
and analysis files. See [Database](database.md) and [Storage](storage.md).

## Extending

- **Agent**: follow the checklist in `apps/evals/src/agents/README.md`.
- **Interface kind**: add it to `evalInterfaceSchema` and the rules in
  `eval-config.schema.ts`, add readiness checks in
  `apps/evals/src/preparation/interfaces/`, then capture and grading support.
- **Requirement kind**: add it to `evalRequirementSchema`, then a grader under
  `apps/evals/src/grading/` wired into `grade-trial.ts`.
