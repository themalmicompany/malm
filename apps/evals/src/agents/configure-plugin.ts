import { agentPluginFormats } from '@malm/eval-contracts';
import type { EvalAgent, PreparedEvalCandidate, PluginFormat } from '@malm/eval-contracts';

export const requirePluginCompatibility = (agents: EvalAgent[], format: PluginFormat) => {
  for (const agent of agents) {
    if (!agentPluginFormats[agent.kind].includes(format)) {
      throw new Error(
        `${agent.kind} cannot natively load ${format} plugins in this evaluator. Select a compatible agent or its native package format; no components were converted or omitted.`,
      );
    }
  }
};

export const configureEvaluationPlugin = (
  agent: EvalAgent,
  candidate: Extract<PreparedEvalCandidate, { kind: 'plugin' }>,
) => {
  requirePluginCompatibility([agent], candidate.format);
  return {
    root: candidate.root,
    name: candidate.identity.name,
    ...(candidate.entry ? { entry: candidate.entry } : {}),
  };
};
