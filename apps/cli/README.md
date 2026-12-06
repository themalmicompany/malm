# Malm CLI

Malm evaluates CLI and MCP interfaces the way agents use them. Each execution keeps its evidence,
grades the results against your requirements and produces a report. `malm` is the command-line
client: it sets up evaluations, runs a local Malm server and reads results.

Full documentation: [docs.malmhq.com](https://docs.malmhq.com).

## Install

Install the CLI from a clone of the [Malm repository](https://github.com/themalmicompany/malm).
You need Docker with Buildx (at least 6 GiB of memory), Git, and macOS or glibc Linux.

```bash
git clone https://github.com/themalmicompany/malm.git
cd malm
bash apps/cli/tooling/bootstrap-portable.sh
export PATH="$PWD/.local/malm-portable/cli/bin:$PATH"
malm --version
```

## First commands

Start a local server, sign in and preview an evaluation:

```bash
malm server up --admin-email you@example.com --admin-name "Your Name" --admin-org "Your Organization"
malm --profile local login
malm --profile local whoami
malm --profile local eval setup --config ./eval.json
malm --profile local eval execute --evaluation EVALUATION_ID --dry-run
```

`server up` needs an `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `DEEPSEEK_API_KEY` for its model
gateway and prints a one-time link to set your password. To install Malm into an existing
Kubernetes cluster, use the Helm chart in `charts/malm`. Malm Cloud is coming soon.

## Learn more

- [Self-host quickstart](https://docs.malmhq.com/self-host/quickstart): install, start a server,
  sign in and run a first evaluation.
- [Quickstart](https://docs.malmhq.com/getting-started): prepare and preview an evaluation.
- [CLI reference](https://docs.malmhq.com/reference/cli): every command and flag.
- [eval.json reference](https://docs.malmhq.com/reference/eval-json): the configuration file.

Use `--json` for one machine-readable result on stdout. `malm --help` lists all commands.
