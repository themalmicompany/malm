# Coding-agent integration

This folder connects the agents Malm evaluates to Harbor's installed-agent interface:
Claude Code (`claude/`), Codex (`codex/`) and OpenCode (`opencode/`). Each agent folder holds its
pinned version in `installation.ts`, its Harbor setup in `configure-harbor-agent.ts` and readers
that turn its native history into call evidence. Shared shell interpretation lives in `shared/`.

Run the tests with `pnpm test apps/evals/src/agents`.

To add an agent:

1. Check that the pinned Harbor version has an adapter, and read the agent's official docs for
   unattended runs, authentication and output.
2. Extend the coding-agent and model-route validation in
   [`packages/eval-contracts/src/`](../../../../packages/eval-contracts/src/).
3. Add an agent folder with `installation.ts` and `configure-harbor-agent.ts`, and register it in
   [`configure-agent.ts`](configure-agent.ts).
4. Use the assigned model endpoint and short-lived credential. Never inherit personal
   subscriptions, host API keys or proxy settings.
5. Check permissions, MCP and plugin setup, cancellation, limits and teardown through the Harbor
   path.
6. Add its evidence reader to [`read-call-observations.ts`](read-call-observations.ts). Keep
   unknown events and check which tool calls, responses and costs the client really records.
7. Run real trials for compatibility, traces and cancellation before calling it supported.
