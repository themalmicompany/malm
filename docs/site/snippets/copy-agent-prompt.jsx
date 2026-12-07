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
1. Check that git, docker and docker buildx work, that node is 22.14 or newer, and that Docker has at least 6 GiB of memory. If not, tell me what to fix and stop.
2. Run \`malm server status\`. If malm is missing, or it rejects the command (an old CLI without server commands): run: npm install -g @malmhq/malm
3. Run \`malm server status\`. If a server is running and reachable, skip to Part 2.
4. Ask me for my email, name and company. If there is no Malm source folder yet, ask me where to put it (suggest ~/malm) and run: git clone https://github.com/themalmicompany/malm.git <folder>. Then give me this command to run in MY OWN terminal, from the Malm source folder, and wait until I say it is done:
   malm server up --admin-email <email> --admin-name "<name>" --admin-org "<company>"
   Explain: it needs a model key for each agent I test: ANTHROPIC_API_KEY for Claude Code, OPENAI_API_KEY for Codex, DEEPSEEK_API_KEY for OpenCode (exported, or typed at its prompt), takes up to 30 minutes the first time, and prints a one-time link where I set my password. Do not run it yourself: its output contains that secret link.
   To run Claude Code on my Claude plan instead of ANTHROPIC_API_KEY, I add --claude-plan to that command, then give me \`malm plan connect claude --container-token\` to run in MY OWN terminal (it runs \`claude setup-token\` and asks me to paste the token); check it with \`malm plan status claude\`.
   On Linux, if \`cat /sys/module/apparmor/parameters/enabled\` prints Y, first give me the sudo commands from https://docs.malmhq.com/guides/local-server#linux-with-apparmor to run in MY OWN terminal.
5. When I confirm, run \`malm server status\` and check the API is reachable.

Part 2: sign in
6. Run \`malm login\` in the background. Show me its "Open <url> and enter code <code>." line exactly, then wait while I approve in my browser.
7. Run \`malm whoami\` and tell me my email and organization.

Part 3: interview me, then write the eval
8. Ask me where to create the eval folder (suggest ./my-eval). Create it, cd into it and run \`malm eval setup --init\`. Read every SKILL.md under .agents/skills/ and follow them.
9. Interview me, a few questions at a time. Do not invent answers. Suggest sensible defaults I can accept.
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
     - Agent model keys are separate from product authentication: they are the server's keys or my Claude plan, from Part 1.
10. Before writing checks, look up the interface's real commands, flags or tools (its --help, README or tool list). Do not guess them. Then write eval.json following https://docs.malmhq.com/guides/set-up-an-eval. Declare each agent's model key name in env with from_env; the server supplies the value. Show me the file and ask for changes.

Part 4: preview, run, report
11. Run \`malm eval setup --config ./eval.json\` and tell me the eval ID. Commit .malm/eval.lock.json if this is a git repository.
12. Run \`malm eval execute --evaluation <eval-id> --dry-run\`. Tell me the trial count, the model allowance and any blockers. Fix blockers with me. If a model is not allowed, use one the preview lists as served and run setup again.
13. Ask me: "Start the eval now?" Only on my yes, run \`malm eval execute --evaluation <eval-id>\` (add --claude-plan if the server runs Claude Code on my Claude plan; never on --dry-run), then \`malm execution watch --evaluation <eval-id> --execution <execution-id>\`.
14. When it finishes, run \`malm execution results\` and \`malm execution download --output ./report\` with the same IDs. Summarize which tasks passed, which failed and why, and tell me to open report/report.html.
15. Suggest one or two concrete changes to my product or eval based on the failures.`;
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
