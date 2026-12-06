import { expect, test } from 'vitest';
import { claudeCode210308Body } from '../fixtures/claude-code-2.1.308-body.ts';
import { prepareModelBody } from './prepare.ts';

const scope = {
  worker_id: '11111111-1111-4111-8111-111111111111',
  token_version: 1,
  execution_id: '22222222-2222-4222-8222-222222222222',
  request_id: '33333333-3333-4333-8333-333333333333',
  owner_epoch: 1,
  trial_id: 'trial-1',
  attempt: 1,
  provider: 'anthropic' as const,
  model: 'claude-sonnet-5-5',
  operation: 'messages' as const,
};

const claudeCodeBody = {
  model: 'claude-sonnet-5-5',
  max_tokens: 128000,
  messages: [
    { role: 'user', content: 'Read the failing test.' },
    { role: 'system', content: 'Answer briefly.', output_config: { effort: 'high' } },
  ],
  stream: true,
};

test('sends the per-turn-control beta when a message carries output_config', () => {
  const { betas } = prepareModelBody(Buffer.from(JSON.stringify(claudeCodeBody)), scope);
  expect(betas).toStrictEqual(['per-turn-control-2026-07-01']);
});

test('does not send the per-turn-control beta without a per-message output_config', () => {
  const body = {
    ...claudeCodeBody,
    messages: [{ role: 'user', content: 'Read the failing test.' }],
  };
  const { betas } = prepareModelBody(Buffer.from(JSON.stringify(body)), scope);
  expect(betas).toStrictEqual([]);
});

test('sends every beta the Claude Code 2.1.308 follow-up turn needs', () => {
  const { betas } = prepareModelBody(Buffer.from(JSON.stringify(claudeCode210308Body)), scope);
  expect(betas).toStrictEqual([
    'context-management-2025-06-27',
    'thinking-display-updates-2026-08-18',
    'per-turn-control-2026-07-01',
  ]);
});
