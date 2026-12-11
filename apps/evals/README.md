# Evaluation execution

`@malm/eval-execution` runs inside trial pods. It prepares the candidate, runs the agent,
captures evidence, grades the trial and renders results. The API and execution controller start it;
the host runs no separate evaluation runner.

```text
CLI → API → PostgreSQL → execution controller → trial pods (this package)
```

| Folder                                                 | Owns                                                       |
| ------------------------------------------------------ | ---------------------------------------------------------- |
| [`src/agents`](src/agents/README.md)     | Claude Code, Codex and OpenCode setup and evidence readers |
| `src/preparation`, `src/execution`                     | Candidate images and trial runs                            |
| [`src/evidence`](src/evidence/README.md)               | Observations read from saved evidence                      |
| [`src/grading`](src/grading/README.md), `src/review`    | Requirement verdicts and independent reviews               |
| `src/results`                                          | Reports, traces and analysis                               |
| `src/storage`, `src/observation`                       | Saved grades and preparations; the Linear observer    |
| [`src/supervision`](src/supervision/capture/README.md) | Preparation, capture, process limits and recovery          |
| `src/runtime`                                          | Small shared host helpers                                  |

Preparation, task and review run as separate isolated processes with their own credentials and
limits. Shared schemas and pure rules live in [`packages/eval-contracts`](../../packages/eval-contracts/).

```bash
pnpm --filter @malm/eval-execution build
pnpm --filter @malm/eval-execution test
```

The build produces the sealed runtime artifact that the server image consumes. To run an
evaluation end to end, start a local server with `malm server up`; see the
[local server guide](../../docs/site/guides/local-server.mdx), including
[Claude plan](../../docs/site/guides/local-server.mdx#claude-plan) and
[ChatGPT plan](../../docs/site/guides/local-server.mdx#chatgpt-plan) authentication.

Trials never hold provider keys. A trial-local forwarder sends model calls to the private model
gateway, which checks ownership and organization policy before calling the provider.
