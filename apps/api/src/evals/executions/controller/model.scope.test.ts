import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { resolveReviewAgent } from '@malm/eval-contracts';
import { controllerModelScope } from './model.ts';

const owner = {
  org_id: randomUUID(),
  execution_id: randomUUID(),
  request_id: randomUUID(),
  controller_id: randomUUID(),
  controller_epoch: 1,
  trial_id: 'trial-1',
  attempt: 1,
  purpose: 'task' as const,
  credential_policy: [],
};
const agent = (kind: 'claude' | 'codex' | 'opencode') => ({
  kind,
  model: kind === 'claude' ? 'claude-sonnet-5-5' : kind === 'codex' ? 'gpt-5.5' : 'openai/gpt-5.5',
  auth: { kind: 'api-key' as const, key_env: 'KEY' },
});

test('on a plan execution only a Claude Code or Codex attempt carries plan_auth', () => {
  expect(controllerModelScope(owner, agent('claude'), true).plan_auth).toStrictEqual(true);
  expect(controllerModelScope(owner, agent('codex'), true).plan_auth).toStrictEqual(true);
  expect(controllerModelScope(owner, agent('opencode'), true)).not.toHaveProperty('plan_auth');
});

test('a key-only execution never carries plan_auth', () => {
  expect(controllerModelScope(owner, agent('claude'), false)).not.toHaveProperty('plan_auth');
});

test('an unserved agent reviewer scope uses the resolved provider route and never plan_auth', () => {
  const reviewer = resolveReviewAgent(agent('claude'), ['deepseek-flash'], false);
  if (!reviewer) {
    throw new Error('Expected a review agent.');
  }
  expect(controllerModelScope(owner, reviewer, false)).toStrictEqual({
    runtime: 'kubernetes_v1',
    ...owner,
    provider: 'deepseek',
    operation: 'chat-completions',
    model: 'deepseek-flash',
  });
});
