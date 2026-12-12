/**
 * Per plan: the in-container credential path its trial pod reads (the controller adds the mount)
 * and the environment names that must never reach its execution.
 */
const planAgents = [
  {
    plan: 'claude-plan',
    kind: 'claude',
    names: ['Claude', 'Claude Code'],
    mount: ['claude', '/run/malm-plan/claude/oauth-token'],
    blocked: [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_CUSTOM_HEADERS',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
    ],
  },
  {
    plan: 'chatgpt-plan',
    kind: 'codex',
    names: ['ChatGPT', 'Codex'],
    mount: ['codex', '/run/malm-plan/codex/auth.json'],
    blocked: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_HOME'],
  },
] as const;

/** The plan credential mounts an execution's agents read and the env names its plans block. */
export const planMounts = (
  planAuth: { plans: readonly string[] } | undefined,
  agents: readonly { kind: string }[],
) => {
  const plans = planAuth?.plans ?? [];
  const used = planAgents.filter(({ plan }) => plans.includes(plan));
  for (const { kind, names } of used) {
    if (!agents.some((agent) => agent.kind === kind)) {
      throw new Error(
        `${names[0]} plan authentication requires an evaluation with at least one ${names[1]} agent.`,
      );
    }
  }
  return {
    mounts: Object.fromEntries(used.map(({ mount }) => mount)),
    blocked: new Set<string>(used.flatMap(({ blocked }) => blocked)),
  };
};
