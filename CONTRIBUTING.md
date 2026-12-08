# Contributing to Malm

Thank you for helping improve Malm. Contributions are welcome through issues, discussions, and pull requests.

New to the codebase? The docs site has a contributor section covering
[setup and the repository layout](docs/site/contribute/index.mdx) and
[testing](docs/site/contribute/testing.mdx).

## Before you start

- Check existing issues and discussions before opening a new one.
- For significant changes, open an issue or discussion first so the design and scope can be agreed.
- Read [GOVERNANCE.md](GOVERNANCE.md) for decisions, triage and maintainership, and [AI_POLICY.md](AI_POLICY.md) before contributing with AI tools.
- Read the [architecture decision records](docs/adr/README.md) before changing a decision they record.
- Do not include credentials, customer data, or other sensitive information in issues or pull requests.

## Development

Malm is a TypeScript monorepo. Evaluations use the same API, queue and worker code in every deployment. The [contributor overview](docs/site/contribute/index.mdx) owns the prerequisites, install and build steps and the CLI source workflow.

CI runs `pnpm check` and `pnpm test`. [Testing](docs/site/contribute/testing.mdx)
owns what each check covers, when to run it locally, the commit hook and the test
commands. The optional Docker recorder
test is enabled with `MALM_CLI_RECORDER_TEST_IMAGE`; see the
[recorder guide](apps/evals/src/evidence/cli-recorder/README.md). Harbor Python
tests continue to use Python unittest.

`pnpm check` also runs `pnpm lint:unused` (knip), which fails on unused files,
exports and dependencies. Delete dead code instead of exporting it "for later";
`knip.json` lists the few files with known dead exports kept until a separate
removal. Guardrail lint rules (unsafe types, `malm/*`, Zod, restricted syntax,
size limits) cannot be disabled inline, and every other `eslint-disable` needs a
`-- reason`.

Source files keep to complexity 8, nesting depth 3, three parameters, 80 lines
per function and 300 lines per file; tests may reach 500 lines. Source parses
JSON with `parseJson` from `@malm/contracts` and a domain Zod schema instead
of calling `JSON.parse`, and selected
`unicorn` rules prefer platform built-ins. Every rule is an error. `pnpm lint`
checks the files changed since the merge base with `origin/main` (CI uses the
pull request's base), so a file you touch must pass every rule, including
violations that predate the rule. Set `LINT_BASE` to compare with another ref, or
run `pnpm lint:eslint <path>` to check any file.
Read Node system error codes with `errorCode(error)` and child-process exit
statuses with `exitCode(error)` from `@malm/os-compat`.

Two TypeScript versions are installed side by side. `tsc` runs TypeScript 7
(`@typescript/native`), so typecheck and build use 7. The `typescript` package
name points at `@typescript/typescript6`, so typescript-eslint, dependency-cruiser
and editors that load the workspace TypeScript use the 6.0 API (`tsc6` runs it).
A TypeScript 7-only error can therefore show in `pnpm check` but not in the
editor. Don't set typescript-eslint's `tsgo` backend: it needs TypeScript 7.1.
Drop the alias once TypeScript 7.1 is stable and typescript-eslint and
dependency-cruiser support it (typescript-eslint#10940).

Keep changes focused and preserve the boundaries between the CLI, control plane, and eval runner. Update relevant documentation and tests with behavior changes.
Group related files in named folders by feature or responsibility. Keep feature-specific helpers with their owning module, and put code shared across modules in `packages/`. The [contributor overview](docs/site/contribute/index.mdx) lists what each application and package owns.

## Vocabulary

Use one word per idea everywhere: the CLI, the API, `eval.json`, Postgres and file names. `eval` stays only in the `eval.json` file name and the `malm eval` command group.

| Idea | Word | Retired words |
|---|---|---|
| The saved definition a user writes (`eval.json`) | evaluation | definition, suite |
| One start of an evaluation | execution | run, job |
| One scenario × agent × repetition inside an execution | trial | task (as a noun for this) |
| One try of a trial (retries) | attempt | — |
| A unit of work the user describes | scenario | task, case |
| Deterministic pass/fail rule on what the agent did | requirement | check, assertion |
| AI-judged statement about the result | expectation | review_expectation, criterion |
| The model-driven tool being tested with (Claude Code, Codex, OpenCode) | agent | coding_agent |
| The CLI, MCP server or plugin being evaluated | interface | target, product (as a noun for this) |
| Stored customer credential | connection | secret (user-facing), credential |
| Tenant | organization (`org_id` in columns) | workspace |
| AI judgment of one trial | review | judge, judgment, grade (user-facing) |
| Report-level AI summary | analysis | — |

`grade` names deterministic grading (`grade_id`, `malm execution grade`); never use it for the AI judgment, which is `review`.

Naming rules:

- Every union is discriminated by `kind`, and a field never repeats its parent's name.
- References end in `<thing>_id`, timestamps in `*_at` and environment-variable names in `*_env`.
- Booleans start with `is_`/`has_` only when the name would otherwise be unclear.
- JSON keys and SQL names are snake_case; enum values are kebab-case.
- No vendor names and no misleading names.

"Run" stays a verb (`runCommand`, `run(`); only the nouns are retired. `pnpm lint:vocabulary`, run by `pnpm check`, prints the file, line, every match and the suggested replacement for each retired word. Its allowlist in `.github/scripts/vocabulary/allowlist.json` is a ratchet: `pnpm lint:vocabulary --update` rewrites the counts after you remove occurrences. It refuses a higher count unless you pass `--allow-increase`; a renamed file is accepted when its new counts do not exceed the counts removed from the deleted paths. An allowlist path that is no longer scanned fails the check, so run `--update` after deleting or moving a file. True exceptions, such as third-party or RFC field names, stay allowlisted and the PR says why in one line.

## Testing

[Testing](docs/site/contribute/testing.mdx) owns the standard checks and the
recipes for starting disposable services; this section owns the complete list of
opt-in variables. `pnpm build && pnpm test` runs the Vitest suite on a fresh
clone without provider keys or running services; it needs `python3` and the
`docker compose` CLI.
`pnpm test:coverage` adds a coverage report, and
[tests/README.md](tests/README.md) maps each core flow to its tests. Tests that
need a provisioned service or a prebuilt image skip themselves when their
variable is unset:

- Services: `MALM_TEST_DATABASE_URL` (a loopback PostgreSQL cluster; see below),
  `MALM_TEST_REDIS_URL` and `MALM_ANALYSIS_TEST_REDIS_URL`.
- Images: `MALM_JUDGE_TEST_IMAGE`, `MALM_OPENCODE_JUDGE_TEST_IMAGE`,
  `MALM_ANALYSIS_TEST_BASE_IMAGE`, `MALM_ANALYSIS_TEST_NODE_IMAGE`,
  `MALM_CONNECTION_TEST_IMAGE` (with `MALM_CONNECTION_DOCKER_CHECK=1`) and
  `MALM_CLI_RECORDER_TEST_IMAGE`.

`MALM_TEST_DATABASE_URL` points at one disposable PostgreSQL cluster on
`127.0.0.1`, for example `postgresql://postgres:integration-test@127.0.0.1:5432/postgres`.
Every database suite creates its own `malm_<suite>_*` database on that cluster
and drops it when it finishes, so no per-suite database or variable is needed.
Roles are cluster-wide and keep a test-only password, so run one suite at a time
and use a throwaway cluster. The Kubernetes rehearsal suites in
`tests/kubernetes/` also fail unless `MALM_KUBERNETES_REHEARSAL=1` is set.
The core CLI journey and the saved review need Linux UID 0 inside their test
container for capture and report filesystem custody.
The download suite also needs `MALM_KUBERNETES_DOWNLOAD_INPUT`.
[`integration.yml`](.github/workflows/integration.yml) shows the exact services and
variables each integration group uses in CI.

Tests that spend money, use a connected account or need Docker and network access
run only with an explicit opt-in:

- `MALM_GRADING_CONTAINER_TEST=1` runs
  `apps/evals/src/grading/container-check.integration.test.ts`, which grades CLI
  recorder output and files produced by a real container. The first run needs
  network access to pull the pinned Node base; the MCP and manifest evidence is
  synthetic.

The [Claude plan fixtures](fixtures/local-eval-run/README.md) document how to
verify live pass and fail grades on a local server.

Linear observation tests use fixture tokens and never call Linear.

### Packaged CLI login

Run from the repository root on Linux with `dbus-run-session` and
`gnome-keyring-daemon` installed (`dbus` and `gnome-keyring` on Debian or Ubuntu).
Export `MALM_TEST_DATABASE_URL` for a disposable PostgreSQL cluster on
`127.0.0.1` with fixture credentials and an explicit port. Unset any `PG*`
environment variables and leave loopback port 18426 free for the test API.

```bash
(
  set -euo pipefail
  : "${MALM_TEST_DATABASE_URL:?Set the disposable PostgreSQL URL}"
  export MALM_TEST_DATABASE_URL
  pnpm --filter @malmhq/malm... build
  mkdir -p "$PWD/apps/cli/.local"
  package_dir=$(mktemp -d "$PWD/apps/cli/.local/cli-login.XXXXXX")
  trap 'rm -rf "$package_dir"' EXIT
  pnpm --filter @malmhq/malm pack --pack-destination "$package_dir"
  tar -xzf "$package_dir"/*.tgz -C "$package_dir"
  export MALM_TEST_CLI_ENTRY="$package_dir/package/dist/index.js"
  export HOME="$package_dir/home"
  export XDG_DATA_HOME="$HOME/data" XDG_RUNTIME_DIR="$HOME/run"
  mkdir -m 700 "$HOME" "$XDG_DATA_HOME" "$XDG_RUNTIME_DIR"
  unset GNOME_KEYRING_CONTROL
  dbus-run-session -- bash -ec '
    printf "\n" | gnome-keyring-daemon --unlock --components=secrets >/dev/null
    node node_modules/vitest/vitest.mjs run tests/api/cli-login.integration.test.ts
  '
)
```

## JSON schemas

Each `*.schema.ts` file defines its Zod schema and inferred types. Schema modules
should have no runtime side effects. JSON Schema is generated from Zod only when a
published artifact needs it; generated `*.schema.json` files are not committed.

JSON Schema describes structural constraints; custom Zod refinements may not be
represented. Zod remains the runtime source of truth.

## Pull requests

Please describe the problem, the approach, and how you verified the change. Keep pull requests small enough to review, and make sure the standard checks pass before requesting review. The [contributor overview](docs/site/contribute/index.mdx) covers review expectations, Conventional Commit titles and the licensing terms.

Merges to `main` need one code-owner review ([CODEOWNERS](.github/CODEOWNERS)), squash merging and the `quality`, `api` and `title` checks. The branch ruleset is kept in [.github/main-ruleset.json](.github/main-ruleset.json); a repository admin applies it with `gh api repos/OWNER/REPO/rulesets --method POST --input .github/main-ruleset.json`.

CI checks and the release build run on GitHub-hosted `ubuntu-latest` runners; forks need no setup. To use a self-hosted runner instead, set the repository variable `CI_RUNNER` (Settings > Secrets and variables > Actions > Variables) to its label. Never set it on a public repository: pull requests from forks would then run untrusted code on that runner.

### Documentation

Every PR must review its documentation impact. Update affected docs in the same
PR, or explain specifically why the existing docs remain accurate. A documentation
change is required when the PR changes a documented behavior or instruction.

- Check the relevant README, architecture page, setup/operations guide and bundled
  CLI Skills when their workflows change. Update examples, configuration, naming
  and diagrams affected by the implementation.
- Keep one authoritative guide per workflow. Link to it instead of copying its
  instructions. Update incoming links when moving or removing pages.
- Describe implemented behavior. Keep future plans and dated verification records
  distinct; a source change is not proof of cloud deployment.
- Verify changed commands, links and diagrams as appropriate. State what was
  checked and what remains unverified.

The PR description must link the documentation updates, or name the docs reviewed
and explain why no update is needed. Do not make unrelated edits merely to touch
a documentation file. Reviewers should require this explanation and resolve stale
instructions before approving the PR.

Malm is maintained by Malm Wealth Oy. Contributions are accepted under the Apache License 2.0 (documentation under CC-BY-4.0); see the [README](README.md#license).

## Releasing the CLI

Only the release owner publishes. Release Please opens a release PR that bumps the version and changelog; the steps below run after it merges. `.github/workflows/release.yml` is the only publish path.

1. **Before the release PR merges:** run `Release dry run` (`release-dry-run.yml`) on the release PR's branch with `workflow_dispatch` and confirm it is green; Release Please opens the PR with the default token, so the `pull_request` trigger does not start it. It packs and smoke-installs the tarball without publishing. No other dry run is needed.
2. **Tag by hand.** After the release PR merges, create the `vX.Y.Z` tag on the Release Please commit on `main` and push it. The workflow only accepts an existing `v*.*.*` tag whose commit is on `main`.
3. **Dispatch** `Release CLI` from `main` with the tag and the full lowercase 40-character commit SHA. It needs the canonical repository, `main` and `MALM_RELEASE_ENABLED=true`; otherwise every job is skipped and nothing fails.
4. **What the workflow does, in order:** resolve the tag to the commit and run `pnpm check`; confirm the `release` environment has exactly one required reviewer (the user in `MALM_RELEASE_REVIEWER_ID`), `main` as its only deployment branch and no admin bypass; build and push the server images for the version in `apps/cli/package.json` (it refuses to overwrite an existing image tag with `IMAGE_TAG_EXISTS`, and fails with `IMAGE_TAG_CHECK_FAILED` when the registry cannot be queried); pack the CLI with `server-images.json`; then wait in the `release` environment for approval. The keyless real-server pre-release job (#78) is a required step between packing and approval, so the approval prompt only appears for a package that passed it. It is not in `release.yml` yet; until #78 merges, run no release.
5. **Approve** the `publish` job as the required reviewer. It re-checks that the tag still points at the approved commit, creates a draft GitHub release with the assets, publishes to npm, verifies the published package and then publishes the release.
6. **Verify** with `npm view @malmhq/malm@X.Y.Z` and the GitHub release assets.

**If a release fails or is rejected before `publish`:** image tags and npm versions are never overwritten or reused. This includes a failed pre-release test after the images are pushed. Fix it on `main` and release the next patch version with a new tag. Do not delete or move the tag. Images pushed for an abandoned version stay unreferenced; nothing points at them until a package is published. If only `publish` fails after the npm version is live, re-run that job as it is (it skips the npm publish and finishes the release) within a day, before the `malm-cli-release` artifact expires.

npm publishing needs a trusted publisher configured for `@malmhq/malm` (repository `themalmicompany/malm`, workflow `release.yml`, environment `release`) in the npm package settings.
