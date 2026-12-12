# Shared sandbox suite

One command runs the same checks against a chosen sandbox. Kubernetes is the
only sandbox it can drive today; `e2b` and `daytona` stop with the step that
lands the provider path. It is a manual, local suite: it spends model tokens,
builds a k3d cluster and must never run in CI.

## What it checks

| Check              | How                                                                                                                                                                            | Expected                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| Passing trial      | The canary `claude-cli-npm` eval, `execution results --check`                                                                                                                  | exit `0`                                              |
| Failing trial      | The canary `claude-fail-call-limit`, `execution results --check`                                                                                                               | exit `2` (not `3`)                                    |
| MCP trial          | The canary `claude-mcp-stdio-npm`                                                                                                                                              | exit `0`                                              |
| Cancel mid-trial   | `claude-cli-npm` again, cancelled once its execution is running                                                                                                                | status `cancelled`                                    |
| Model key          | Every process environment in the trial sandbox is hashed in place; only a SHA-256 digest of the key enters the sandbox                                                          | `absent` on Kubernetes today                          |
| Evidence complete  | `execution download`: each receipt says complete, the inventory has `result.json`, the task trajectory and CLI invocation records, and every file is on disk at its recorded size | no problems                                           |
| Nothing left running | No trial or reviewer sandbox pods are left in the trials namespace                                                                                                            | none                                                  |

The model key is expected to be **absent** on Kubernetes because the model
gateway holds it and hands the trial a per-trial grant. Step 8 of #144 delivers
the key into the trial pod; when that lands, change the Kubernetes entry in
`tests/acceptance/sandbox-suite/suite.ts` to `present`. A sandbox that cannot
hide the key is checked for delivery instead, so the expectation is per sandbox,
not a constant in the check.

## Keys

The suite reads only these names, from the environment first and the repo `.env`
second. It maps them in the command and never prints or logs a value:

| Name                    | Used for                                                                    |
| ----------------------- | --------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY_DUC` | The model. Mapped to `ANTHROPIC_API_KEY` for `malm ai-providers add anthropic --from-env` only. |
| `E2B_API_KEY`           | The `e2b` sandbox, once step 4 lands.                                       |
| `DAYTONA_API_KEY`       | The `daytona` sandbox, once step 4 lands.                                   |

The evals declare their model key under `env`; the controller replaces that
value with a per-trial grant, so the real key never enters a trial from the eval.

## Run it

Requires Docker with 6 GiB free, Node 22.18 or later, a `malm` built from this
checkout on `PATH` (or `MALM_BIN`), and the model key above.

```sh
pnpm build
pnpm suite:sandbox --sandbox kubernetes
```

Print the plan first. It starts nothing and spends nothing:

```sh
pnpm suite:sandbox --sandbox kubernetes --plan
```

| Flag        | Meaning                                                              |
| ----------- | -------------------------------------------------------------------- |
| `--sandbox` | Required. `kubernetes` today; `e2b` and `daytona` are refused clearly. |
| `--plan`    | Show the sandbox, the keys it will read and every check, then exit.   |
| `--timeout` | Bound each execution watch in seconds. Default `1800`.                |
| `--output`  | Put the run's evidence and logs in a new directory under this path.   |
| `--help`    | Print usage.                                                          |

The suite starts its own local server with a temporary `MALM_HOME`, adds the
Anthropic provider, runs the checks, then runs `malm server down` and removes the
temporary home. It prints the run directory holding the evidence, the command
logs and the table. Exit codes: `0` every check passed, `1` a check failed, `2`
usage, an unsupported sandbox or a missing key.

The suite also tears down on Ctrl-C. A hard kill can leave the `malm` k3d cluster
behind; remove it before the next run.

## Time and model cost

These are estimates, not measured runs:

- **Duration:** roughly 15–30 minutes on a warm machine. Starting the k3d server
  and preparing three evals dominates; the canary, with over twenty evals, takes
  30+ minutes.
- **Model spend:** four trials on `claude-sonnet-5-5`, about 100k–150k input and
  5k–10k output tokens, so roughly **$0.25–$0.50** at the price snapshot's
  $2 input and $10 output per million tokens. The cancelled trial spends less.

## Adding a sandbox

After step 4 lets the server select a provider sandbox, run
`malm sandboxes use <provider> --secret <name>` before the checks, add the
sandbox to `sandboxes` in `suite.ts` with its provider key name and model-key
expectation, and mark it supported. The checks themselves stay the same.
