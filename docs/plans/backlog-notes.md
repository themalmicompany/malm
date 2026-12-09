# Backlog notes

Known work that a delivered PR left out on purpose. Remove an entry when a PR
fixes it.

## Capture path lint debt

These files exceed the lint limits that apply when a file is touched. `main`
already had every error below. The capture export fix (refs #207) left them in
place because the signature changes cascade through the capture path and its
largest tests.

| File                                                                         | Errors                                                     |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `apps/api/src/evals/executions/controller/capture/compute-download.ts`       | max-params 1, max-lines-per-function 1, complexity 1, max-depth 5 |
| `apps/api/src/evals/executions/controller/capture/compute-download.test.ts`  | max-lines 1                                                |
| `apps/api/src/evals/executions/controller/capture/plans.ts`                  | max-params 5, complexity 5, max-lines 1                    |
| `apps/evals/src/execution/kubernetes/capture-export.ts`                      | complexity 1                                               |
| `tests/kubernetes/controller-ownership-capture-release.integration.test.ts`  | max-lines 1, complexity 1                                  |

Why it was not fixed there:

- Removing a parameter from `downloadComputeCapture` changes `collect.ts`, the
  `collectControllerCapture` callers, `core-flow.fixture.ts` and
  `collect.test.ts`, and each of those already has its own lint debt.
- The `plans.ts` signature changes reach about 42 call sites in about 6 files,
  including tests with lint debt.
- The two oversized test files need to be split by behavior.

Fix it as a separate refactor of the capture path, with no behavior change,
before the next change to these files.
