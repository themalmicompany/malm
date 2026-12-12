import { expect, test } from 'vitest';
import { modelRouteForAgent } from './route.ts';
import type { EvalAgent } from '../../config/eval-agent.schema.ts';

const claude: EvalAgent = {
  kind: 'claude',
  model: 'claude-sonnet-5-5',
  auth: { kind: 'api-key', key_env: 'ANTHROPIC_API_KEY' },
};
const codex: EvalAgent = {
  kind: 'codex',
  model: 'gpt-5.5',
  auth: { kind: 'api-key', key_env: 'OPENAI_API_KEY' },
};

test('each agent keeps its own provider and exact wire model', () => {
  expect(modelRouteForAgent(claude)).toStrictEqual({
    provider: 'anthropic',
    operation: 'messages',
    model: 'claude-sonnet-5-5',
  });
  expect(modelRouteForAgent(codex)).toStrictEqual({
    provider: 'openai',
    operation: 'responses',
    model: 'gpt-5.5',
  });
  expect(
    modelRouteForAgent({
      kind: 'opencode',
      model: 'deepseek/flash',
      auth: { kind: 'api-key', key_env: 'DEEPSEEK_API_KEY' },
    }),
  ).toStrictEqual({ provider: 'deepseek', operation: 'chat-completions', model: 'flash' });
});
