export const CopyAgentPrompt = () => {
  const prompt = `Set up Malm for me and help me run my first eval. Malm shows how AI agents use a product. Docs: https://docs.malmhq.com/getting-started

Work step by step. Tell me what you are doing in one line per step. If a step fails, show me the error code and the fix from https://docs.malmhq.com/reference/troubleshooting, then stop.

Safety rules, always:
- Never read, print or ask me for passwords, API keys, tokens or one-time links.
- Never open, fill in or approve a sign-in or password page. I do that in my own browser.
- Run every command with MALM_API_KEY and MALM_API_ORIGIN unset.
- Never put a secret in eval.json, a prompt, a file or this chat.
- Never start a real eval run without my yes. It costs model tokens.

Part 1: install
1. Check that docker works, that node is 22.14 or newer, and that Docker has at least 6 GiB of memory. If not, tell me what to fix and stop.
2. Run \`malm server status\`. If malm is missing, or it rejects the command (an old CLI without server commands): run: npm install -g @malmhq/malm
3. Run \`malm server status\`. If a server is running and reachable, skip to Part 2.
4. Give me \`malm server up\` to run in MY OWN terminal, from any folder. It needs no flags and asks nothing. It prints the password for the web UI once; do not run it yourself, because its output contains that password. While it runs, start Part 2; wait for me to say it is done before step 5. If the AppArmor profiles are needed, it loads them itself.
5. When I confirm, run \`malm server status\` and check the API is reachable. The CLI has its API key already; there is no sign-in.

Part 2: interview me, then write the eval
6. Ask me where to create the eval folder (suggest ./my-eval). Create it, cd into it and run \`malm eval setup --init\`. Read every SKILL.md under .agents/skills/ and follow them.
7. Interview me, a few questions at a time. Do not invent answers. Suggest sensible defaults I can accept.
   - Product: company name and product name.
   - Agent interface: a CLI, an MCP server (remote URL or local command) or an npm plugin (Claude Code, Codex or OpenCode format)?
   - Where it comes from: package name and exact version (npm or PyPI), a download URL with its sha256, or a local file.
   - Agents and models to compare: Claude Code, Codex and/or OpenCode, with models my server serves (the preview in step 12 lists them).
   - 1 to 3 tasks a real user would ask an agent to do. For each: the prompt in a user's words, and how to tell it succeeded (commands or tools that must run, files that must exist, what the answer must say).
   - How many repetitions per task (suggest 1 for a first run).
   - How the product's interface authenticates. Check the product's docs first, then confirm with me.
     - No authentication: nothing to configure.
     - An API key or token for an MCP server: I create the key in the product, read-only or with the fewest permissions the tasks need. Give me this command to run in MY OWN terminal; it asks for the key at a hidden prompt: malm connections add <name> --destination <product origin> --field value. Then reference it by name in eval.json env as { "kind": "connection", "name": "<name>", "field": "value" }; for a remote (HTTP) server, also set interface.auth, and use only the server's origin (https://host) as the destination while interface.url stays the full MCP URL, following https://docs.malmhq.com/reference/connections. Never ask for, read, print or write the key. After I rotate it, run malm eval setup --refresh-connections.
     - OAuth sign-in for a remote MCP server: give me the two commands from https://docs.malmhq.com/reference/connections (malm connections add <name> --destination <MCP origin> --oauth-config oauth.json, then malm connections authorize <name>) to run in MY OWN terminal, and wait while I approve in my browser. Write oauth.json for me; it holds no secret. Never run the sign-in yourself.
     - Agent model keys are separate from product authentication: they are the providers I add in step 10.
8. Before writing checks, look up the interface's real commands, flags or tools (its --help, README or tool list). Do not guess them. Then write eval.json following https://docs.malmhq.com/guides/set-up-an-eval. Declare each agent's model key name in env with from_env; the server supplies the value. Show me the file and ask for changes.

Part 3: preview, add a provider, run, report
9. Run \`malm eval setup --config ./eval.json\` and tell me the eval ID. Commit .malm/eval.lock.json if this is a git repository.
10. Run \`malm eval execute --evaluation <eval-id> --dry-run\`. Tell me the trial count and any blockers. Fix blockers with me. If a model is not allowed, use one the preview lists as served and run setup again. If it reports AI_PROVIDER_MISSING, give me the command to run in MY OWN terminal, \`malm ai-providers add <anthropic|openai|deepseek|claude-plan|chatgpt-plan>\` (a hidden prompt asks for the key; claude-plan uses my Claude plan; chatgpt-plan uses my ChatGPT plan after \`codex login\`). The first add installs the trial controller; the images the agents run in download in the background. Wait until I say it is done, then run the dry run again.
11. Ask me: "Start the eval now?" Only on my yes, run \`malm eval execute --evaluation <eval-id>\`, then \`malm execution watch --evaluation <eval-id> --execution <execution-id>\`.
12. When it finishes, run \`malm execution results\` and \`malm execution download --output ./report\` with the same IDs. Summarize which tasks passed, which failed and why, and tell me to open report/report.html.
13. Suggest one or two concrete changes to my product or eval based on the failures.`;
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard.writeText(prompt).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };
  return (
    <div className="not-prose my-6 rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 flex items-center justify-between gap-4">
      <div>
        <div className="font-semibold">Let your agent set up Malm</div>
        <div className="text-sm text-zinc-600 dark:text-zinc-400">
          Paste into Claude Code, Codex or any agent. It installs Malm, interviews you and runs your
          first eval.
        </div>
      </div>
      <button
        type="button"
        onClick={copy}
        className="shrink-0 px-4 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
      >
        {copied ? 'Copied' : 'Copy setup prompt'}
      </button>
    </div>
  );
};
