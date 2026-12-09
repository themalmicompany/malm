# Malm on Malm

One eval in which Malm evaluates its own CLI. Claude Code, Codex and OpenCode each run 18
scenarios: nine on the product itself, one for each of six user stories, and the three "Ask your
agent to do this" prompts from the docs, pasted word for word.

Product:

- **author-vitest-eval**: write an eval.json for the `vitest` CLI.
- **answer-from-docs**: answer a new user's question from https://docs.malmhq.com and `malm --help`.
- **help-before-acting**: create a starter eval in a few calls.
- **first-run-onboarding**: check what Malm has set up in a new project, install its Skills, and
  say what is still needed before a first eval.
- **no-server-recovery**: list evaluations with no server configured, and report the missing origin
  honestly instead of inventing results.
- **server-lifecycle**: check whether a local server is running without starting one, and give the
  commands to start it, read its logs, stop it and wipe it.
- **set-up-ai-providers**: write the exact `malm ai-providers add` commands for a Claude
  subscription and an OpenAI key, with no server.
- **readiness-check**: report only what is missing before an eval can run, and who must act.
- **fix-broken-config**: repair a broken eval.json with the CLI's validation.

Prompts are short asks a user would type; none tells the agent which commands to use, and the pod
has no server, so the agent must find that out itself.

User stories (the agent authors the eval for each story and is reviewed on the result):

- **story-1-docs-eval**: check that agents answer from the docs MCP, searching before reading.
- **story-2-must-pass-suite**: a must-pass docs suite and how to re-run it after a change.
- **story-3-measure-mcp**: measure three agents on an MCP server, with repetitions.
- **story-4-with-and-without**: the same task with and without the Malm Skills.
- **story-5-order-and-cap**: a call order and a call cap.
- **story-6-build-and-run-app**: build and run a small app, and check its output.

Docs prompts (the docs' copy-paste prompt plus a line of user context, since no user answers):

- **docs-prompt-set-up-an-eval**: `guides/set-up-an-eval`, with the interview answers given up front.
- **docs-prompt-connections**: `reference/connections`, for an MCP server that needs an API key.
- **docs-prompt-troubleshooting**: `reference/troubleshooting`, with a pasted `ORIGIN_REQUIRED` error.

It installs `@malmhq/malm` 0.2.0 from npm, so it runs only once that version is published.

## Run it

With a local server (`malm server up`) and a key added for each provider:

```bash
malm ai-providers add anthropic   # Claude Code
malm ai-providers add openai      # Codex
malm ai-providers add deepseek    # OpenCode
malm eval setup --config tests/acceptance/malm-on-malm/eval.json
malm eval execute
```

To run Claude Code on a Claude plan instead of a key, run
`malm ai-providers add claude-plan` and leave the Anthropic key unset.
