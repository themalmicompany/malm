# Evidence used for grading

This folder turns saved task evidence into the observations the grader reads.
[`read-grade-evidence.ts`](read-grade-evidence.ts) assembles them and validates the result
with `gradingObservationsSchema` in [`observations.schema.ts`](observations.schema.ts). It never
runs the candidate, and debrief calls are not task evidence. The CLI recorder is described in
[`cli-recorder/`](cli-recorder/README.md); the verdict rules are in the
[grading guide](../grading/README.md).

Run the tests with `pnpm test apps/evals/src/agents/shared apps/evals/src/grading`.

## Shell submissions

A shell submission is the agent's original shell tool call; its exit code and output belong to the
whole submission. The shared
[`interpret-shell-submissions.ts`](../agents/shared/interpret-shell-submissions.ts) parses
it with the Tree-sitter Bash grammar, without running it, and records each candidate command
with its character range. Literal arguments resolve; dynamic ones stay null.

Only a direct, completed command with literal arguments gets its own exit code and output.
Pipelines, conditionals, sequences, background work, expansions and most redirection stay
uncertain. That is conservative attribution, not a claim that the command failed. Unknown exits or
outputs never establish a pass or a fail.

## Ordering contract

Call observations may carry `ordering`, a list of source-scoped positions:

```text
scope | basis (trace/clock) | started | completed or null | evidence references
```

A scope is one saved trace or one task CLI recorder directory. Positions compare only within the
same scope and basis; they are not global timestamps. Completion cannot precede start, and
conflicting facts stay unknown. Calls in one trace batch have no order. Wall-clock timestamps are
display data only: never use array order, ID sorting or timestamp ties as proof, and never merge
separate CLI and MCP clocks. Ordering is optional, so evidence without it still supports ordinary
checks.
