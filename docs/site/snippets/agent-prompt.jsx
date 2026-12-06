export const AgentPrompt = ({ prompt, page, label = 'Copy prompt' }) => {
  const rules = `Safety rules, always:
- Never read, print or ask me for passwords, API keys, tokens, one-time links or sign-in codes.
- Never open, fill in or approve a sign-in or password page. I do that in my own browser.
- Never put a secret in eval.json, a prompt, a file or this chat.
- Ask me before anything that costs model tokens, changes a server or cluster, or deletes data.`;
  const full = `${prompt.trim()}

Read https://docs.malmhq.com${page}.md for the exact commands. Use \`--json\` and follow each result's next_action. If a command fails, look up its error code at https://docs.malmhq.com/reference/error-codes, tell me what it means, and stop.

${rules}`;
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard.writeText(full).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };
  return (
    <div className="not-prose my-6 rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 flex items-center justify-between gap-4">
      <div>
        <div className="font-semibold">Ask your agent to do this</div>
        <div className="text-sm text-zinc-600 dark:text-zinc-400">
          Paste into Claude Code, Codex or any agent.
        </div>
      </div>
      <button
        type="button"
        onClick={copy}
        className="shrink-0 px-4 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
      >
        {copied ? 'Copied' : label}
      </button>
    </div>
  );
};
