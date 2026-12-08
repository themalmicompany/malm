# Real-server job

`run.sh` starts a real local Malm server on a fresh Docker host and checks everything that needs no
model. It uses no secret and no model key. It takes the canary evals in [`../canary/evals`](../canary/README.md).

It runs from [`real-server.yml`](../../../.github/workflows/real-server.yml) on `workflow_dispatch`,
and `Release CLI` calls it before its approval gate. It does not run on pull requests.

## What it does

1. `server up` with no provider key, sign in, then setup and a dry run on one eval.
2. `server up` again with placeholder keys (a fixed string no provider accepts). That installs the
   controller and the sealed runtime, which preparation needs. No trial ever reaches a model.
3. Every file in `checks/`, in name order:
   - `10-dry-run.sh`: setup and `eval execute --dry-run` for every canary eval, every agent included. A blocker fails it.
   - `20-preparation.sh`: one real execution per interface kind, source kind and plugin format. It waits
     until preparation has finished, then cancels. A preparation failure or a timeout fails it.
4. `server status`, then `server down`, and no `k3d-malm` container is left.

Preparation does not depend on the agent, so an eval of another agent is prepared only when its
interface or source kind has no earlier eval. That is why `codex-plugin`, `codex-plugin-agent-plugins`
and `opencode-plugin` run and `codex-cli-npm` does not.

## Add a test

Add `checks/NN-name.sh`. It is sourced by `run.sh`, so it can use `check`, `row`, `jv`, `M`
(server commands), `MA` (commands as the signed-in admin), `EVAL_IDS` (eval name to ID, from
`10-dry-run.sh`), `EVALS` and `WORK`. Call `row <name> <expected> <actual> bad` for a failure. Write
logs to `$WORK/log/`: they are printed when any row fails. Never print a secret.

To try it on a branch before the workflow is on `main`, run `bash tests/acceptance/real-server/run.sh`
on a Docker host with the CLI built (`pnpm --filter "@malmhq/malm..." build`) and `MALM_BIN=apps/cli/dist/index.js`.
It runs `server down` and `up` itself, so do not start it while another `malm server` run uses the cluster.
