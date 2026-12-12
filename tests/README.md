# Tests

This folder holds tests that cross more than one module: `api`, `secrets`, `database`, `docs`, `ci`, `helm`, `flows`, `kubernetes` and the shared `support` fixtures. Unit tests live next to their code.

| Command              | What it runs                                               |
| -------------------- | ---------------------------------------------------------- |
| `pnpm test`          | Every `*.test.ts` from `vitest.config.ts`.                 |
| `pnpm test:coverage` | The same run with a V8 coverage report in `coverage/`.     |
| `pnpm test:browser`  | The report and reader browser tests. CI does not run them. |

Suites that need Postgres, Docker or Kubernetes skip unless their variable is set.
[CONTRIBUTING.md](../CONTRIBUTING.md#testing) lists the variables, and the
[testing guide](https://docs.malmhq.com/contribute/testing) explains how to run them.

## Core flow map

The strongest boundary test for each core flow. Paths are under `tests/` unless they start with
`apps/`. CI: Q is `quality.yml`, CA is `integration.yml`.

| Flow                                  | Strongest boundary test                                                                                                                                                                              | CI    |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Sync a definition and inputs          | `flows/execution/setup-sync.integration.test.ts`                                                                                                                                                     | CA    |
| Submit, run, grade, download a report | `flows/execution/core-flow.integration.test.ts`                                                                                                                                                      | CA    |
| Reject an invalid result download     | `flows/analysis/results-download-integrity.test.ts`                                                                                                                                               | Q     |
| Submit an evaluation                  | `flows/execution/submission.integration.test.ts`                                                                                                                                                     | CA    |
| Schedule and run a trial              | `kubernetes/scheduling/postgres.integration.test.ts`, `kubernetes/model-gateway-*.integration.test.ts`                                                                                     | CA    |
| Capture evidence                      | `kubernetes/controller-capture.integration.test.ts`                                                                                                                                            | CA    |
| Grade                                 | `apps/evals/src/review/review-runner.integration.test.ts`, `kubernetes/controller-observation-grading.integration.test.ts`, `kubernetes/controller-saved-review.integration.test.ts` | Q, CA |
| Submit and publish an analysis        | `flows/analysis/submission.integration.test.ts`, `flows/analysis/service-*.integration.test.ts`, `flows/publication/flow*.integration.test.ts`                                                          | CA    |
| Auth and tenant isolation             | `api/built-in-auth-*.integration.test.ts`, `api/cli-login.integration.test.ts`, `secrets/workflow.integration.test.ts`                                                                             | CA    |
| Cancel, interrupt and recover         | `kubernetes/controller-ownership-*.integration.test.ts`, `kubernetes/controller-restart.integration.test.ts`, `flows/execution/actions.integration.test.ts`                                | CA    |
| Secrets                           | `secrets/workflow.integration.test.ts`, `apps/evals/src/execution/connections/files.integration.test.ts`                                                                                         | CA    |
| Shared sandbox suite                  | `acceptance/sandbox-suite` (manual; needs Docker and model tokens)                                                                                                                        | —     |

Known gaps: the trial downloads suite needs a live input and runs in no workflow, and delivery of a
resolved secret into a real Kubernetes trial pod is not tested in CI; only the clean-clone k3d run
(FOUND-221) exercises it. The shared sandbox suite runs locally by design, never in CI. Update this
map when a suite is added, wired into CI or removed.
