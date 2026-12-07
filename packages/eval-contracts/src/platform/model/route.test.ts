import { expect, test } from 'vitest';
import { modelRouteForAgent, resolveReviewAgent } from './route.ts';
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

test('an agent whose model is served reviews itself unless it runs on the plan', () => {
  expect(resolveReviewAgent(claude, ['claude-sonnet-5-5', 'gpt-5.5'], false)).toStrictEqual(claude);
  expect(resolveReviewAgent(codex, ['claude-sonnet-5-5', 'gpt-5.5'], false)).toStrictEqual(codex);
  expect(resolveReviewAgent(claude, undefined, true)).toStrictEqual(claude);
});

test('a plan agent, or an unserved one, takes the first served review model on its provider route', () => {
  const openai = resolveReviewAgent(claude, ['gpt-5.5'], true);
  expect(openai).toStrictEqual(codex);
  expect(resolveReviewAgent(claude, ['claude-sonnet-5-5'], true)).toStrictEqual(claude);
  const deepseek = resolveReviewAgent(claude, ['deepseek-flash'], true);
  expect(deepseek).toStrictEqual({
    kind: 'opencode',
    model: 'deepseek/deepseek-flash',
    auth: { kind: 'api-key', key_env: 'DEEPSEEK_API_KEY' },
  });
  if (!deepseek) {
    throw new Error('Expected a review agent.');
  }
  expect(modelRouteForAgent(deepseek)).toStrictEqual({
    provider: 'deepseek',
    operation: 'chat-completions',
    model: 'deepseek-flash',
  });
  expect(resolveReviewAgent(claude, ['gpt-5.5'], false)).toStrictEqual(codex);
});

test('no served review model resolves to nothing', () => {
  expect(resolveReviewAgent(claude, [], true)).toBeUndefined();
  expect(resolveReviewAgent(claude, [], false)).toBeUndefined();
});
