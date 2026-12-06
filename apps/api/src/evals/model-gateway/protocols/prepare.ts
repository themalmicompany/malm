import { parseJson } from '@malm/contracts';
import type { z } from 'zod';
import {
  anthropicRequestSchema,
  type authorizedModelScopeSchema as modelScopeSchema,
} from '../gateway.schema.ts';
import { ModelError } from '../limits.ts';
import { chatRequestSchema, responsesRequestSchema } from './requests.schema.ts';

export const prepareModelBody = (raw: Buffer, scope: z.infer<typeof modelScopeSchema>) => {
  const input = parseJson(raw.toString('utf8'));
  let serialized: string,
    stream: boolean,
    output: number,
    betas: string[] = [];
  if (scope.operation === 'messages') {
    const request = anthropicRequestSchema.parse(input);
    serialized = JSON.stringify({ ...request, service_tier: 'standard_only' });
    stream = request.stream;
    output = request.max_tokens;
    betas = [
      ...(request.context_management ? ['context-management-2025-06-27'] : []),
      ...(request.thinking?.display === 'updates' ? ['thinking-display-updates-2026-08-18'] : []),
      ...(request.messages.some((message) => message.output_config)
        ? ['per-turn-control-2026-07-01']
        : []),
    ];
    if (request.model !== scope.model) {
      throw new ModelError('MODEL_BODY_INVALID');
    }
  } else if (scope.operation === 'chat-completions') {
    const request = chatRequestSchema.parse(input);
    output = request.max_completion_tokens ?? request.max_tokens ?? 4096;
    if (request.model !== scope.model || (request.max_tokens && request.max_completion_tokens)) {
      throw new ModelError('MODEL_BODY_INVALID');
    }
    serialized = JSON.stringify({
      ...request,
      ...(request.stream ? { stream_options: { include_usage: true } } : {}),
      ...(request.max_completion_tokens ? {} : { max_tokens: output }),
    });
    stream = request.stream;
  } else {
    const request = responsesRequestSchema.parse(input);
    if (request.model !== scope.model) {
      throw new ModelError('MODEL_BODY_INVALID');
    }
    serialized = JSON.stringify({ ...request, store: false });
    stream = request.stream;
    output = request.max_output_tokens ?? 0;
  }
  return { body: serialized, stream, tokens: Buffer.byteLength(serialized) + output + 1024, betas };
};
