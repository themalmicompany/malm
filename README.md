![Malm: Agents are users too. Open-source evals that show where coding agents get stuck using your CLI, MCP server or plugin.](docs/assets/malm-banner.png)

<p align="center">
  <a href="https://github.com/themalmicompany/malm/actions/workflows/quality.yml"><img alt="Checks run with GitHub Actions" src="https://img.shields.io/badge/checks-GitHub%20Actions-5369D8?style=flat-square&labelColor=2D2D2D&logo=githubactions&logoColor=white"></a>
  <a href="LICENSE"><img alt="License Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-B74747?style=flat-square&labelColor=2D2D2D"></a>
</p>

<p align="center">
  <a href="https://docs.malmhq.com/">Docs</a>
</p>

---

Malm shows how AI agents use your product.

- **Evals** give agents like Claude Code, Codex and OpenCode real tasks through your CLI, MCP server or plugin, record every call, and grade what they did.

Open source under Apache 2.0. Runs on your own machine.

## Get started

You need:

- macOS or glibc Linux
- Node.js 22.14+
- Git
- Docker with Buildx and 6 GiB of memory
- A model key: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `DEEPSEEK_API_KEY`

The local server runs Claude Code, Codex and OpenCode. Claude Code needs `ANTHROPIC_API_KEY`, Codex `OPENAI_API_KEY`, and OpenCode `DEEPSEEK_API_KEY`. Claude Code can also run on a Claude plan (`malm server up --claude-plan`). Install the CLI, start a local server and sign in:

```sh
npm install -g @malmhq/malm
git clone https://github.com/themalmicompany/malm.git
cd malm
malm server up --admin-email you@example.com --admin-name "Your Name" --admin-org "Your Organization"
malm login
```

Open the set-password link that `server up` prints, then run `malm login`.

**Linux:** Ubuntu's apt Node is too old: use [nodejs.org](https://nodejs.org)
or nvm, and run `sudo apt install libatomic1 docker.io docker-buildx`. Then run
`sudo usermod -aG docker $USER` and log in again. With AppArmor enabled, `server up`
with a model key or `--claude-plan` stops with `APPARMOR_FALLBACK_REFUSED` until you
[load two profiles](https://docs.malmhq.com/guides/local-server#linux-with-apparmor).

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
