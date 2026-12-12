# 5. Test what users see

**Status:** proposed, December 2026

## Context

Malm has 379 unit test files and 115 integration test files. Most of them import
the code they test: 155 unit test files mock collaborators, and most integration
tests call controller functions and read Postgres tables directly. A refactor
that keeps behavior the same still breaks them, so every change edits code and
tests together, and a passing suite says little about what a user gets. Nothing
runs the packed `malm` CLI against a real `malm server up` automatically.

## Decision

- **Behavior is tested from the outside.** Integration tests drive Malm only
  through the CLI (with `--json`), the HTTP API and `eval.json`, and judge only
  what a user sees: exit code, JSON envelope, error code and hint, report and
  downloads. A test changes only when product behavior changes.
- **Reach inside to arrange, never to judge.** A test may kill a pod, restart the
  controller or seed state that no command can create. It still judges the
  result through the CLI or API.
- **Unit tests are few and kept on purpose.** They stay only for rules that are
  costly to get wrong and slow to reach from outside: validation, error codes and
  hints, secret redaction, auth checks, admission and resource math, parsers.
  Tests that assert on mocks or restate the code are deleted.
- **Real models run before a release, not per change.** The canary evals check
  that every agent and interface kind runs. Malm on Malm checks that agents can
  use the CLI. The release owner runs both and records the results in the
  release notes.

## Consequences

- Malm needs a fake model server and a harness that runs the packed CLI against
  a local server, before the black-box flows can replace anything.
- Lint enforces the boundary: black-box flows can't import from `apps/` or
  `packages/`.
- An old test is deleted only once a flow covers its behavior.
- Per-change runs get slower, because each one starts a local server. Unit
  tests stay as the fast check an agent gets in seconds.
