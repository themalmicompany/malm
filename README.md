![Malm: Agents are users too. Build and evaluate the interfaces they use.](docs/assets/malm-banner.png)

<p align="center">
  <a href="https://github.com/themalmicompany/malm/actions/workflows/quality.yml"><img alt="Checks run with GitHub Actions" src="https://img.shields.io/badge/checks-GitHub%20Actions-5369D8?style=flat-square&labelColor=2D2D2D&logo=githubactions&logoColor=white"></a>
  <a href="LICENSE"><img alt="License Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-B74747?style=flat-square&labelColor=2D2D2D"></a>
</p>

<p align="center">
  <a href="https://docs.malmhq.com/">Docs</a> /
  <a href="https://docs.malmhq.com/roadmap">Roadmap</a>
</p>

---

Malm shows how AI agents use your product.

- **Evals** give agents like Claude Code and Codex real tasks through your CLI, MCP server or plugin, record every call, and grade what they did.
- **The web page check** tests whether agents can find and read your docs.

Open source under Apache 2.0. Runs on your own machine or cluster.

## Get started

You need:

- macOS or glibc Linux
- Node.js 22.14+ and npm 11+
- Git
- Docker with Buildx and 6 GiB of memory
- An `ANTHROPIC_API_KEY`

The local server runs Claude Code. Install the CLI, start a local server and sign in:

```sh
npm install -g @malmhq/malm
git clone https://github.com/themalmicompany/malm.git
cd malm
malm server up --admin-email you@example.com --admin-name "Your Name" --admin-org "Your Organization"
malm login
```

Open the set-password link that `server up` prints, then run `malm login`.

**Linux and remote hosts:** Ubuntu's apt Node is too old: use
[nodejs.org](https://nodejs.org) or nvm, and run
`sudo apt install libatomic1 docker.io docker-buildx`. With AppArmor (stock
Ubuntu), `server up` stops with `APPARMOR_FALLBACK_REFUSED` until you
[load two profiles](https://docs.malmhq.com/reference/local-server#linux-with-apparmor).
On a remote host, run `ssh -L 3100:127.0.0.1:3100 <host>` from your machine so
the set-password and login links open there.

The [Quickstart](https://docs.malmhq.com/getting-started) walks through your
first eval. To install Malm in an existing Kubernetes cluster, use the
[Helm chart](charts/malm).

## Learn more

- [Documentation](https://docs.malmhq.com/)
- [Roadmap](https://docs.malmhq.com/roadmap)

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md), [GOVERNANCE.md](GOVERNANCE.md) and,
if you use AI tools, [AI_POLICY.md](AI_POLICY.md). Share
[ideas](https://github.com/themalmicompany/malm/discussions/categories/ideas),
raise [issues](https://github.com/themalmicompany/malm/issues) or open a pull
request.

## License

Malm is licensed under the [Apache License 2.0](LICENSE). The docs in `docs/` are licensed under [CC-BY-4.0](docs/LICENSE). Copyright 2026 Malm Wealth Oy. Each first-party package's `license` field says `Apache-2.0`; CI checks these fields and the licenses of shipped dependencies (see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)).
