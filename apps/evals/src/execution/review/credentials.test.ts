import { expect, test } from 'vitest';
import type { EvalAgent } from '@malm/eval-contracts';
import { acquireReviewCredentials } from './credentials.ts';

const nonce = 'n'.repeat(43);
const claude: EvalAgent = {
  kind: 'claude',
  model: 'claude-sonnet-5-5',
  auth: { kind: 'api-key', key_env: 'ANTHROPIC_API_KEY' },
};

test('a key reviewer sends its nonce as the provider key, as before', () => {
  expect(acquireReviewCredentials(claude, nonce, false)).toStrictEqual({
    environment: { ANTHROPIC_API_KEY: nonce },
    secrets: [nonce],
  });
});

test('a plan reviewer sends no provider key and still redacts its nonce', () => {
  expect(acquireReviewCredentials(claude, nonce, true)).toStrictEqual({
    environment: {},
    secrets: [nonce],
  });
});

test('only a Claude reviewer can run on the plan', () => {
  const codex: EvalAgent = { ...claude, kind: 'codex', model: 'gpt-5.5' };
  expect(() => acquireReviewCredentials(codex, nonce, true)).toThrow(
    'Only a Claude reviewer runs on the Claude plan.',
  );
});
