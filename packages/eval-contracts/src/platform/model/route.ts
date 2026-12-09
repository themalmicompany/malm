import type { z } from 'zod';
import { evalAgentSchema } from '../../config/eval-agent.schema.ts';
import type { EvalAgent } from '../../config/eval-agent.schema.ts';

import { modelRouteSchema } from './route.schema.ts';
import type { modelOperationSchema } from './route.schema.ts';

/** Clients keep their native wire protocol; grants bind the provider and exact wire model. */
export const modelRouteForAgent = (agent: EvalAgent) => {
  evalAgentSchema.parse(agent);
  const [provider, ...parts] = agent.model.split('/');
  return modelRouteSchema.parse(
    agent.kind === 'opencode'
      ? {
          provider,
          operation:
            provider === 'anthropic'
              ? 'messages'
              : provider === 'deepseek'
                ? 'chat-completions'
                : 'responses',
          model: parts.join('/'),
        }
      : {
          provider: agent.kind === 'claude' ? 'anthropic' : 'openai',
          operation: agent.kind === 'claude' ? 'messages' : 'responses',
          model: agent.model.replace(agent.kind === 'claude' ? /^anthropic\//u : /^openai\//u, ''),
        },
  );
};

export const modelOperationPath = (operation: z.infer<typeof modelOperationSchema>) =>
  operation === 'messages'
    ? '/v1/messages'
    : operation === 'responses'
      ? '/v1/responses'
      : '/v1/chat/completions';

/**
 * The agent that reviews one trial's agent: the agent itself when it runs on the plan or the
 * gateway serves its model, else the first served review model. `undefined` means the gateway
 * serves no review model; callers refuse. `served` undefined means no list to check.
 */
export const resolveReviewAgent = (
  agent: EvalAgent,
  served: readonly string[] | undefined,
  runsOnPlan: boolean,
): EvalAgent | undefined => {
  if (served === undefined || runsOnPlan || served.includes(modelRouteForAgent(agent).model)) {
    return agent;
  }
  const [model] = served;
  if (model === undefined) {
    return undefined;
  }
  const keyed = (kind: 'claude' | 'codex' | 'opencode', model: string, key_env: string) =>
    evalAgentSchema.parse({ kind, model, auth: { kind: 'api-key', key_env } });
  return model.startsWith('claude-')
    ? keyed('claude', model, 'ANTHROPIC_API_KEY')
    : model.startsWith('deepseek-')
      ? keyed('opencode', `deepseek/${model}`, 'DEEPSEEK_API_KEY')
      : keyed('codex', model, 'OPENAI_API_KEY');
};

/** On the plan a Claude agent reviews itself and any other agent falls back to this Claude model; no provider key. */
export const planReviewAgent = (agent: EvalAgent): EvalAgent =>
  agent.kind === 'claude'
    ? agent
    : evalAgentSchema.parse({
        kind: 'claude',
        model: 'claude-sonnet-5-5',
        auth: { kind: 'api-key', key_env: 'ANTHROPIC_API_KEY' },
      });
