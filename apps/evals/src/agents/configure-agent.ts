import type { EvalAgent } from '@malm/eval-contracts';
import { configureCodexAgent } from './codex/configure-harbor-agent.ts';
import { configureClaudeAgent } from './claude/configure-harbor-agent.ts';
import { configureOpenCodeAgent } from './opencode/configure-harbor-agent.ts';

export const configureEvaluationAgent = (
  agent: EvalAgent,
  index = 0,
  claudePlanMountPath?: string,
) => {
  switch (agent.kind) {
    case 'codex':
      return configureCodexAgent(agent, index);
    case 'claude':
      return configureClaudeAgent(agent, index, claudePlanMountPath);
    case 'opencode':
      return configureOpenCodeAgent(agent, index);
  }
};
