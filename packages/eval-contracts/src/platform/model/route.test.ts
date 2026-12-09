import { expect, test } from 'vitest';
import { modelRouteForAgent, planReviewAgent, resolveReviewAgent } from './route.ts';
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

test('an agent on the plan, or whose model is served, reviews itself', () => {
  expect(resolveReviewAgent(claude, ['claude-sonnet-5-5', 'gpt-5.5'], false)).toStrictEqual(claude);
  expect(resolveReviewAgent(codex, ['claude-sonnet-5-5', 'gpt-5.5'], false)).toStrictEqual(codex);
  expect(resolveReviewAgent(claude, undefined, false)).toStrictEqual(claude);
  expect(resolveReviewAgent(claude, ['gpt-5.5'], true)).toStrictEqual(claude);
  expect(resolveReviewAgent(claude, [], true)).toStrictEqual(claude);
});

test('an unserved agent takes the first served review model on its provider route', () => {
  expect(resolveReviewAgent(claude, ['gpt-5.5'], false)).toStrictEqual(codex);
  expect(resolveReviewAgent(codex, ['claude-sonnet-5-5'], false)).toStrictEqual(claude);
  const deepseek = resolveReviewAgent(claude, ['deepseek-flash'], false);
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
});

test('no served review model resolves to nothing', () => {
  expect(resolveReviewAgent(claude, [], false)).toBeUndefined();
});

test('on the plan a Claude agent reviews itself and any other agent falls back to Claude', () => {
  expect(planReviewAgent({ ...claude, model: 'claude-opus-5-5' })).toStrictEqual({
    ...claude,
    model: 'claude-opus-5-5',
  });
  expect(planReviewAgent(codex)).toStrictEqual(claude);
});
