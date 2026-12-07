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

Start a local server, sign in and preview an evaluation:

```bash
malm server up --admin-email you@example.com --admin-name "Your Name" --admin-org "Your Organization"
malm login
malm whoami
malm eval setup --config ./eval.json
malm eval execute --evaluation EVALUATION_ID --dry-run
```

`server up` reads a model key for its model gateway: `ANTHROPIC_API_KEY` for Claude Code, `OPENAI_API_KEY` for Codex, and `DEEPSEEK_API_KEY` for OpenCode. Without one, or `--claude-plan`, the server starts but can't run trials. It prints a one-time link to set your password.

## Learn more

- [Quickstart](https://docs.malmhq.com/getting-started): install, start a server, sign in and run a
  first evaluation.
- [CLI reference](https://docs.malmhq.com/reference/cli): every command and flag.
- [eval.json reference](https://docs.malmhq.com/reference/eval-json): the configuration file.

Use `--json` for one machine-readable result on stdout. `malm --help` lists all commands.
