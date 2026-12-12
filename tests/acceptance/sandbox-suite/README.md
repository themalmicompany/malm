# Shared sandbox suite

One command runs the same checks against a chosen sandbox. Kubernetes is the
only sandbox it can drive today; `e2b` and `daytona` stop with the step that
lands the provider path. It is a manual, local suite: it spends model tokens,
builds a k3d cluster and must never run in CI.

## What it checks

- **Passing trial.** The canary `claude-cli-npm` eval run to completion;
  `execution results --check` must exit `0`.
- **Failing trial.** The canary `claude-fail-call-limit`; `--check` must exit
  `2`, not `3`.
- **MCP trial.** The canary `claude-mcp-stdio-npm`; `--check` must exit `0`.
- **Cancel mid-trial.** `claude-cli-npm` again, cancelled once its execution is
  running; the settled status must be `cancelled`.
- **Model key.** Every process environment in the trial sandbox is hashed in
  place. Only a SHA-256 digest of the key enters the sandbox, and the check
  reads back one word. On Kubernetes the expected answer is `absent`: the model
  gateway holds the key and gives the trial a per-trial grant.
- **Evidence complete.** `execution download` must write a complete controller
  receipt for the trial, its inventory must include `result.json`, the task
  trajectory and CLI invocation records, and every listed file must be on disk
  at its recorded size.
- **Nothing left running.** No trial, reviewer or child sandbox pod (anything
  carrying the `malm-runtime` label) may remain in the trials namespace.

The model-key expectation is per sandbox, never a constant in the check. Step 8
of #144 delivers the key into the trial pod; when that lands, change the
Kubernetes entry in `suite.ts` to `present`. A sandbox that cannot hide the key
is then checked for delivery instead. The probe reads delivered process
environments, which is how Malm delivers model secrets.

## Keys

The suite reads only these names, from the environment first and the repo `.env`
second. It maps them in the command and never prints, logs or writes a value:

| Name                    | Used for                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `ANTHROPIC_API_KEY_DUC` | The model. Mapped to `ANTHROPIC_API_KEY` for `malm ai-providers add anthropic --from-env` only. |
| `E2B_API_KEY`           | The `e2b` sandbox, once step 4 lands.                                                            |
| `DAYTONA_API_KEY`       | The `daytona` sandbox, once step 4 lands.                                                        |

The evals declare their model key under `env`; the controller replaces that value
with a per-trial grant, so the real key never enters a trial from the eval.

## Run it

Requires Docker with 6 GiB free, Node 22.18 or later, and the model key above.
`pnpm suite:sandbox` uses `apps/cli/dist/index.js` from this checkout when it
exists, and `malm` on `PATH` otherwise; set `MALM_BIN` to choose another binary.

```sh
pnpm build
pnpm suite:sandbox --sandbox kubernetes
```

Print the plan first. It starts nothing, spends nothing and does not require a
key:

```sh
pnpm suite:sandbox --sandbox kubernetes --plan
```

| Flag        | Meaning                                                                 |
| ----------- | ----------------------------------------------------------------------- |
| `--sandbox` | Required. `kubernetes` today; `e2b` and `daytona` are refused clearly.  |
| `--plan`    | Show the sandbox, the keys it will read and every check, then exit.     |
| `--timeout` | Bound each execution watch in seconds. Default `1800`.                  |
| `--output`  | Put the run's evidence and logs in a new directory under this path.     |
| `--help`    | Print usage.                                                            |

The suite starts its own local server with a temporary `MALM_HOME`, adds the
Anthropic provider, runs the checks with a progress line each, then runs
`malm server down` and removes the temporary home. It prints the run directory
holding the evidence, the command logs and the table, plus the next step. Exit
codes: `0` every check passed, `1` a check failed, `2` usage, an unsupported
sandbox or a missing key. Plan mode is exempt from the missing-key check.

The suite also tears down on Ctrl-C: it stops starting new checks, aborts the
child command in flight, and a second Ctrl-C exits immediately. A hard kill can
leave the `malm` k3d cluster behind; remove it before the next run.

## Time and model cost

These are estimates, not measured runs:

- **Duration:** roughly 15–30 minutes on a warm machine. Starting the k3d server
  and preparing three evals dominates; the canary, with over twenty evals, takes
  30+ minutes.
- **Model spend:** four trials on `claude-sonnet-5-5`, about 100k–150k input and
  5k–10k output tokens, so roughly **$0.25–$0.50** at the price snapshot's $2
  input and $10 output per million tokens. The cancelled trial spends less.

## Adding a sandbox

Step 4 adds a server-side sandbox setting. When it lands: select the provider
before the checks, add the sandbox to `sandboxes` in `suite.ts` with its
provider key name and model-key expectation, and mark it supported. The checks
themselves stay the same.
