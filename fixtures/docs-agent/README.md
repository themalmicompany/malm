# Public docs agent eval

This fixture checks whether an agent can find Malm's setup commands using only the public
docs at `https://docs.malmhq.com`.

`discovery/eval.json` targets the docs MCP server at `https://docs.malmhq.com/mcp`. One Claude
Code trial and one Codex trial look up the exact commands to install the CLI, start a local server
and check the signed-in account, create and synchronize a valid `eval.json`, and preview a run,
read its report and download its evidence. The requirements check that the agent searched, read at
least one full page, wrote a report and used at most 12 docs calls. `expectations` grade
command accuracy and whether the agent names a gap instead of inventing a step.

The eval schema cannot restrict an MCP server to some of its tools. The prompt and preparation
files limit the agent to the read-only `search_malm` and `query_docs_filesystem_malm` tools, but
the server still exposes the others.

`malm eval setup` writes an evaluation ID into the file, so run it on a copy:

```bash
fixture_dir=$(mktemp -d)
cp -R fixtures/docs-agent/discovery "$fixture_dir/"
malm eval setup --config "$fixture_dir/discovery/eval.json" \
  --input preparation/AGENTS.md \
  --input preparation/CLAUDE.md
```

The fixture reads `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` through host environment references
in `env`; never put values in the file. Submitting it calls paid models. This fixture only finds
commands; it does not prove that installation or a run works.
