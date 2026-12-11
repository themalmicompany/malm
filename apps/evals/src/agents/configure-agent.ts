import type { EvalAgent } from '@malm/eval-contracts';
import { configureCodexAgent } from './codex/configure-harbor-agent.ts';
import { configureClaudeAgent } from './claude/configure-harbor-agent.ts';
import { configureOpenCodeAgent } from './opencode/configure-harbor-agent.ts';

export const configureEvaluationAgent = (
  agent: EvalAgent,
  index = 0,
  /** The in-pod plan credential paths, set only for agents that run on their plan. */
  planMounts: { claude?: string; codex?: string } = {},
) => {
  switch (agent.kind) {
    case 'codex':
      return configureCodexAgent(agent, index, planMounts.codex);
    case 'claude':
      return configureClaudeAgent(agent, index, planMounts.claude);
    case 'opencode':
      return configureOpenCodeAgent(agent, index);
  }
};
