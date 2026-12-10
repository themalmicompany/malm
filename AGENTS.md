# Malm repository instructions

`CLAUDE.md` imports this file.

## Repository boundaries

- `apps/cli/` is the product entry point, `apps/api/` owns authentication
  and product APIs, and `apps/evals/` runs evaluations.
- Keep feature code with its owner. Shared libraries go in `packages/`,
  shared synthetic inputs in `fixtures/`, and cross-module tests in `tests/`.
- Malm has no stable release yet, so backward compatibility isn't required.
  Remove old commands, flags, schemas, readers and paths outright, with no
  deprecation windows or compatibility shims. Still keep production data safe:
  migrations must not lose data. Keep Redis model budgets. Trial pods must
  never receive database, storage, Kubernetes or cloud-management credentials.

## Engineering rules

All agents apply these rules when scoping, implementing or reviewing work.

1. Trace the existing behavior through its callers, contracts and failure paths.
   Reproduce bugs before fixing them. Check official docs for the installed
   version when library behavior matters.
2. Make the smallest complete change. Prefer direct code and reuse existing
   behavior. Give each rule one owner and use clear names. Add abstractions
   only for a concrete need. Finish the affected callers, exports, configuration
   and docs. Keep unrelated cleanup out of the task.
3. Use Drizzle schemas for database types and Zod at trust boundaries. Define
   public API contracts explicitly. Keep errors actionable with stable codes and
   correlation IDs. Preserve server explanations through the CLI.
4. Preserve tenant isolation, credential boundaries, durability, cancellation,
   idempotency and recovery. Check what happens on interruption and retry.
5. The commit hook only checks formatting and lint of staged files; CI's Quality
   job runs the full `pnpm check`. Run `pnpm check` locally when a change
   alters exported types or signatures, lint, format, TypeScript or build
   configuration, or dependencies, or before asking for human review when CI is
   unavailable. Run relevant acceptance checks.
   Use Vitest for TypeScript tests and prefer full-object `toStrictEqual` for
   structured contracts.
   Record what was verified and what remains unverified. CI, merge, deployment
   and feature acceptance each require their own evidence.
6. Keep every CLI command usable by agents: it honors the global `--json`
   envelope, its result names a follow-up step (`HumanResult.next` is
   required and appears in JSON as `next`), and its failures throw a
   `CliError` with a declared code and a recovery hint. Lint rejects a bare
   `throw new Error` in `apps/cli/src`.
7. Follow the [PR documentation requirements](CONTRIBUTING.md#documentation).
   Update affected authoritative docs or explain in the PR why they still apply.

## Where to look

- Setup and product context: [README](README.md). Public behavior:
  [product docs](docs/site), `packages/contracts` and owning feature schemas.
- Architecture: [overview](docs/architecture/README.md).
- Infrastructure: [infrastructure](infra/README.md).
