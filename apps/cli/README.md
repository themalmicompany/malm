# Malm CLI

Malm evaluates CLIs, MCP servers and plugins the way agents use them. Each execution keeps its evidence,
grades the results against your requirements and produces a report. `malm` is the command-line
client: it sets up evaluations, runs a local Malm server and reads results.

Full documentation: [docs.malmhq.com](https://docs.malmhq.com).

## Install

You need Node.js 22.14+, Docker with Buildx (at least 6 GiB of memory), Git, and macOS or glibc Linux.

```bash
npm install -g @malmhq/malm
malm --version
```

The package is also an agent plugin: it ships `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json` beside its bundled Skills, so an eval can load the Malm Skills from `@malmhq/malm` as a plugin. Set the eval's `interface.format` to `claude` or `codex`.

To work on the CLI itself, see [Contribute](https://docs.malmhq.com/contribute).

## First commands

Start a local server and preview an evaluation:

```bash
malm server up
malm eval setup --config ./eval.json
malm eval execute --evaluation EVALUATION_ID --dry-run
malm ai-providers add anthropic
malm eval execute --evaluation EVALUATION_ID
```

`server up` asks nothing and prints the web UI password once. The dry run reports `AI_PROVIDER_MISSING` until you add a provider with `malm ai-providers add <anthropic|openai|deepseek|claude-plan|chatgpt-plan>`.

## Learn more

- [Quickstart](https://docs.malmhq.com/getting-started): install, start a server, sign in and run a
  first evaluation.
- [CLI reference](https://docs.malmhq.com/reference/cli): every command and flag.
- [eval.json reference](https://docs.malmhq.com/reference/eval-json): the configuration file.

Use `--json` for one machine-readable result on stdout. `malm --help` lists all commands.
