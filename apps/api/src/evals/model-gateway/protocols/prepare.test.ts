import { describe, expect, test } from 'vitest';
import { claudeCode210308Body } from '../fixtures/claude-code-2.1.308-body.ts';
import { codex0177FirstBody } from '../fixtures/codex-0.177.1-body.ts';
import { codex0177ToolSearchBody } from '../fixtures/codex-0.177.1-tool-search.ts';
import { prepareModelBody } from './prepare.ts';

type Scope = Parameters<typeof prepareModelBody>[1];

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
const prepare = (body: unknown, operationScope: Scope = scope) =>
  prepareModelBody(Buffer.from(JSON.stringify(body)), operationScope);

describe('Claude Code /v1/messages bodies', () => {
  test('forwards the captured 2.1.308 turn unchanged apart from the standard tier', () => {
    const prepared = prepare({ ...claudeCode210308Body, service_tier: 'priority' });
    expect(JSON.parse(prepared.body)).toStrictEqual({
      ...claudeCode210308Body,
      service_tier: 'standard_only',
    });
    expect(prepared.stream).toBe(true);
  });

  test.each([
    ['another model than the grant', { ...claudeCode210308Body, model: 'claude-opus-5-5' }],
    ['no output limit', { ...claudeCode210308Body, max_tokens: undefined }],
  ])('rejects %s', (_name, body) => {
    expect(() => prepare(body)).toThrow();
  });
});

describe('Codex 0.177.1 /v1/responses bodies', () => {
  const responsesScope = {
    ...scope,
    provider: 'openai' as const,
    model: 'gpt-5.5',
    operation: 'responses' as const,
  };

  test.each([
    ['first request with the client tool_search tool', codex0177FirstBody],
    ['request carrying tool_search_call and tool_search_output', codex0177ToolSearchBody],
  ])('passes the captured %s unchanged', (_name, body) => {
    expect(JSON.parse(prepare(body, responsesScope).body)).toStrictEqual(body);
  });

  // The operator key is shared, so the provider never stores a trial's response.
  test('forces store off', () => {
    expect(
      JSON.parse(prepare({ ...codex0177FirstBody, store: true }, responsesScope).body),
    ).toStrictEqual(codex0177FirstBody);
  });

  test('rejects another model than the grant', () => {
    expect(() => prepare({ ...codex0177FirstBody, model: 'gpt-5.4' }, responsesScope)).toThrow();
  });
});
