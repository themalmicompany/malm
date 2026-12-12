![Malm: Agents are users too. Open-source evals that show where agents get stuck using your CLI, MCP server or plugin.](docs/assets/malm-banner.png)

<p align="center">
  <a href="https://github.com/themalmicompany/malm/actions/workflows/quality.yml"><img alt="Checks run with GitHub Actions" src="https://img.shields.io/badge/checks-GitHub%20Actions-5369D8?style=flat-square&labelColor=2D2D2D&logo=githubactions&logoColor=white"></a>
  <a href="LICENSE"><img alt="License Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-B74747?style=flat-square&labelColor=2D2D2D"></a>
</p>

<p align="center">
  <a href="https://docs.malmhq.com/">Docs</a>
</p>

---

Malm is open-source evals for agents. It shows whether AI agents can finish real tasks with your MCP server, CLI, plugin or docs.

- **Evals** give agents like Claude Code, Codex and OpenCode real tasks through your CLI, MCP server or plugin, record every call, and grade what they did.

Open source under Apache 2.0. Runs on your own machine.

## Get started

You need:

- macOS or glibc Linux
- Node.js 22.14+
- Git
- Docker with Buildx and 6 GiB of memory
- An Anthropic, OpenAI or DeepSeek API key, or a Claude or ChatGPT plan, before your first run

Install the CLI and start a local server:

```sh
npm install -g @malmhq/malm
git clone https://github.com/themalmicompany/malm.git
cd malm
malm server up
```

`server up` asks nothing. It prints the web UI password for `admin@malm.local` once. Save it: Malm can't show it again. The CLI is ready to use.

Before your first run, add a provider: `malm ai-providers add anthropic`. It also accepts `openai`, `deepseek`, `claude-plan` and `chatgpt-plan` (after `codex login`).

**Linux:** Ubuntu's apt Node is too old: use [nodejs.org](https://nodejs.org)
or nvm, and run `sudo apt install libatomic1 docker.io docker-buildx`. Then run
`sudo usermod -aG docker $USER` and log in again.

The [Quickstart](https://docs.malmhq.com/getting-started) walks through your
first eval.

## Learn more

- [Documentation](https://docs.malmhq.com/)

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md), [GOVERNANCE.md](GOVERNANCE.md) and,
if you use AI tools, [AI_POLICY.md](AI_POLICY.md). Share
[ideas](https://github.com/themalmicompany/malm/discussions/categories/ideas),
raise [issues](https://github.com/themalmicompany/malm/issues) or open a pull
request.

## License

Malm is licensed under the [Apache License 2.0](LICENSE). The docs in `docs/` are licensed under [CC-BY-4.0](docs/LICENSE). Copyright 2026 Malm Wealth Oy. Each first-party package's `license` field says `Apache-2.0`; CI checks these fields and the licenses of shipped dependencies (see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)).
