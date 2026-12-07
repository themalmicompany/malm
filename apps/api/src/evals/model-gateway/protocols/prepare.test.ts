import { describe, expect, test } from 'vitest';
import { claudeCode210308Body } from '../fixtures/claude-code-2.1.308-body.ts';
import { codex0164FirstBody, codex0164ToolSearchBody } from '../fixtures/codex-0.164.0-body.ts';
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

describe('Codex 0.164.0 /v1/responses bodies', () => {
  const responsesScope = {
    ...scope,
    provider: 'openai' as const,
    model: 'gpt-5.5',
    operation: 'responses' as const,
  };
  const prepare = (body: unknown) =>
    prepareModelBody(Buffer.from(JSON.stringify(body)), responsesScope);

  test.each([
    ['first request with the client tool_search tool', codex0164FirstBody],
    ['request carrying tool_search_call and tool_search_output', codex0164ToolSearchBody],
  ])('passes the captured %s unchanged', (_name, body) => {
    expect(JSON.parse(prepare(body).body)).toStrictEqual(body);
  });

  const toolSearch = { type: 'tool_search', execution: 'client', parameters: {} };
  const withTools = (...tools: unknown[]) => ({ ...codex0164FirstBody, tools });

  test.each([
    ['server-executed tool_search', withTools({ ...toolSearch, execution: 'server' })],
    ['tool_search with an extra key', withTools({ ...toolSearch, extra: 1 })],
    ['hosted web_search', withTools({ type: 'web_search' })],
    ['hosted code_interpreter', withTools({ type: 'code_interpreter', container: 'auto' })],
    [
      'tool_search_call without a client execution',
      {
        ...codex0164FirstBody,
        input: [{ type: 'tool_search_call', call_id: 'c', arguments: {}, execution: 'server' }],
      },
    ],
    [
      'tool_search_output carrying a hosted tool',
      {
        ...codex0164FirstBody,
        input: [
          {
            type: 'tool_search_output',
            call_id: 'c',
            execution: 'client',
            tools: [{ type: 'web_search' }],
          },
        ],
      },
    ],
  ])('rejects %s', (_name, body) => {
    expect(() => prepare(body)).toThrow();
  });
});
