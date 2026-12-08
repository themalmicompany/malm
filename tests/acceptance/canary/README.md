# Canary evals

Committed Malm evals and one driver, `run.sh`, that runs them on a fresh local server. It replays
the manual 0.1.0 dogfood runs so a regression in the server, the runtime or an agent shows up
before a release.

**It needs Docker (6 GiB or more), takes 30+ minutes, spends model tokens and rebuilds the local
`malm` k3d cluster.** No workflow runs it yet, and no pull request may: it needs provider keys, which
a fork must never see. A job that runs it belongs on `main` only, with the keys from repository
secrets. Do not start it while another `malm server` run uses the cluster: it runs `server down` and
`up` itself.

The keyless half, with no model and no secret, runs before every release as the
[real-server job](../real-server/README.md) over the same `evals/` folders.

For one eval that runs all three agents on Malm itself, see [Malm on Malm](../malm-on-malm/README.md).

## Run it

From a Malm checkout, with a `malm` binary built from that checkout on `PATH` (or set `MALM_BIN`):

```bash
export ANTHROPIC_API_KEY=...        # Claude Code evals
export OPENAI_API_KEY=...           # Codex evals
export DEEPSEEK_API_KEY=...         # OpenCode evals
export CLAUDE_CODE_OAUTH_TOKEN=...  # optional, from `claude setup-token`, for the Claude plan phase
bash tests/acceptance/canary/run.sh
```

Keys are read from the environment by name and are never printed. An agent whose key is missing is
skipped with a printed reason, and so is the Claude plan phase without a token. `CANARY_ONLY="a b"`
runs only the named evals in phase 3; `CANARY_WATCH_TIMEOUT` (seconds, default 1800) bounds each run.

The driver prints a table of check, expected, actual and result, and exits non-zero on any
unexpected result. Skipped rows don't fail it. It leaves the server running.

## What it covers

| Phase | Steps                                                                                                                  |
| ----- | ---------------------------------------------------------------------------------------------------------------------- |
| 1     | `server up` with no provider keys; the gateway has no routes.                                                          |
| 2     | `server up` again with keys; the gateway gains the routes for every key set.                               |
| 3     | Every eval below, one trial each. Must-fail evals must grade fail (`results --check` exit 2, not 3).                   |
| 4     | On `claude-cli-npm`: grade, review, render, rerun, report download, cancel while queued, cancel while running.        |
| 5     | In-place upgrade (`up` again): the API answers, evaluations and gateway routes are kept.                               |
| 6     | `down`, then `up --claude-plan` with no keys, `plan connect claude`, and a `--claude-plan` run of `claude-cli-npm`.    |
| 7     | `down`, then `up` and one more eval.                                                                                   |

## Evals

Each folder holds one `eval.json` with one agent, one scenario and one trial.
Names start with the agent; the driver reads it from the name and expects a pass unless the name contains `-fail-`.

- CLI: npm `semver`, PyPI `sqlite-utils`, an uploaded script (`claude-cli-local`) and a downloaded `jq`
  with its SHA-256 (`claude-cli-download`). The jq URL is the arm64 build, so run on an arm64 host or
  change the URL and checksum.
- `mcp-http`: Microsoft Learn MCP, for each agent.
- `mcp-stdio`: the npm `sequential-thinking` server for each agent and the PyPI `mcp-server-time`
  server for Claude. Both only compute; neither writes to its install directory.
- Plugins, each in its own format: `claude-plugin` (`@faircopy/plugin`), `codex-plugin`
  (`@tanaab/codex-tools`), `codex-plugin-agent-plugins` (`@klingai/plugin-global`, `agent-plugins`
  format) and `opencode-plugin` (`@tarquinen/opencode-dcp`).
- Must fail: `claude-fail-call-limit` runs three calls against a limit of one;
  `claude-fail-sequence` asks for the opposite of the order its `sequence` requires.

`tests/acceptance/canary.test.ts` validates every `eval.json` against the setup schema and checks
the matrix coverage. It runs in the normal test suite and needs neither Docker nor keys.
