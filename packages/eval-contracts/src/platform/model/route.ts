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
