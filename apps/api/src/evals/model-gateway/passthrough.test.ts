import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { openDatabase } from '../../database/connection.ts';
import { createModelGateway } from './gateway.ts';
import { controllerModelScopeSchema } from './gateway.schema.ts';
import { claudeCode210308WebSearchBody } from './fixtures/claude-code-2.1.308-body.ts';
import {
  codex0164FirstBody,
  codex0164WebSearchCall,
  codex0164WebSearchTool,
} from './fixtures/codex-0.164.0-body.ts';

const orgId = randomUUID();
const host = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<{ scope: unknown; redis_run_id: string }>>(),
  metered: vi.fn<(result: unknown) => Promise<void>>(),
}));
vi.mock('./controller.ts', () => ({
  resolveControllerModelNonce: host.resolve,
  withControllerModelAttempt: vi.fn(),
}));
vi.mock('./redis.ts', () => ({ requireModelRedis: () => Promise.resolve('a'.repeat(40)) }));
vi.mock('./metering.ts', () => ({ beginModelCall: () => Promise.resolve(host.metered) }));
vi.mock('./budget.ts', () => ({
  allocateModelBudget: () =>
    Promise.resolve({
      org_id: orgId,
      action_revision: 1,
      allocation_id: randomUUID(),
      redis_run_id: 'a'.repeat(40),
      calls: 5,
      tokens: 1000,
    }),
  reserveModelCall: () => Promise.resolve('request-1'),
  dispatchControllerModelCall: () => Promise.resolve(),
  settleControllerModelCall: () => Promise.resolve(),
}));

const sse = (...events: unknown[]) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
const replies: Record<string, string> = {
  '/v1/messages': sse(
    { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 10 } } },
    {
      type: 'message_delta',
      usage: { output_tokens: 5, server_tool_use: { web_search_requests: 2 } },
    },
    { type: 'message_stop' },
  ),
  '/v1/responses': sse({
    type: 'response.completed',
    response: {
      model: 'gpt-5.5',
      status: 'completed',
      service_tier: 'default',
      output: [codex0164WebSearchCall, { type: 'message', role: 'assistant', content: [] }],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  }),
};
let received: { url: string; headers: IncomingHttpHeaders; body: unknown }[] = [];
const forwardedHeaders = ['x-api-key', 'authorization', 'anthropic-version', 'anthropic-beta'];
const provider = createServer((request, response) => {
  void text(request).then((body) => {
    const url = request.url ?? '';
    received.push({
      url,
      headers: Object.fromEntries(forwardedHeaders.map((name) => [name, request.headers[name]])),
      body: JSON.parse(body),
    });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(replies[url]);
  });
});
const pool = openDatabase('postgresql://malm:fixture@127.0.0.1:1/malm_passthrough_test');
const redis = new Redis({
  maxRetriesPerRequest: 0,
  enableOfflineQueue: false,
  commandTimeout: 1000,
  connectTimeout: 1000,
  lazyConnect: true,
});
let gateway: ReturnType<typeof createModelGateway>;

beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  expect.assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${String(address.port)}`;
  gateway = createModelGateway(
    pool,
    redis,
    {
      signingKey: 's'.repeat(32),
      providers: [
        {
          provider: 'anthropic',
          operation: 'messages',
          providerUrl: `${origin}/v1/messages`,
          providerKey: 'operator-anthropic-key',
          allowedModels: ['claude-sonnet-5-5'],
        },
        {
          provider: 'openai',
          operation: 'responses',
          providerUrl: `${origin}/v1/responses`,
          providerKey: 'operator-openai-key',
          allowedModels: ['gpt-5.5'],
        },
      ],
    },
    undefined,
    pool,
  );
});
afterAll(async () => {
  provider.close();
  redis.disconnect();
  await pool.$client.end();
});

const forward = async (
  operation: 'messages' | 'responses',
  body: unknown,
  anthropic?: { version: string; beta: string },
) => {
  received = [];
  host.metered.mockClear();
  host.resolve.mockResolvedValue({
    redis_run_id: 'a'.repeat(40),
    scope: controllerModelScopeSchema.parse({
      runtime: 'kubernetes_v1',
      org_id: orgId,
      execution_id: randomUUID(),
      request_id: randomUUID(),
      controller_id: randomUUID(),
      controller_epoch: 1,
      trial_id: 'scenario-0-agent-0-repeat-1',
      attempt: 1,
      purpose: 'task',
      provider: operation === 'messages' ? 'anthropic' : 'openai',
      operation,
      model: operation === 'messages' ? 'claude-sonnet-5-5' : 'gpt-5.5',
    }),
  });
  const source = Readable.from([Buffer.from(JSON.stringify(body))]);
  const response = await gateway.forward('nonce', source, undefined, operation, anthropic);
  await text(response.body);
  await vi.waitFor(() => {
    expect(host.metered).toHaveBeenCalledOnce();
  });
  return host.metered.mock.calls[0]?.[0];
};

// Claude Code's Read tool returns images and PDFs inside a tool_result; a
// resumed WebSearch turn replays the provider's own hosted-tool blocks.
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
const pdf = {
  type: 'document',
  source: { type: 'base64', media_type: 'application/pdf', data: 'AA==' },
};
const claudeCodeHostedTurn = {
  ...claudeCode210308WebSearchBody,
  messages: [
    ...claudeCode210308WebSearchBody.messages,
    {
      role: 'assistant',
      content: [
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'q' } },
        {
          type: 'web_search_tool_result',
          tool_use_id: 'srvtoolu_1',
          content: [
            {
              type: 'web_search_result',
              url: 'https://a.test',
              title: 'A',
              encrypted_content: 'e',
            },
          ],
        },
        {
          type: 'text',
          text: 'Found it.',
          citations: [
            { type: 'web_search_result_location', url: 'https://a.test', cited_text: 'a' },
          ],
        },
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.pdf' } },
      ],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [image, pdf] }],
    },
  ],
};
const usage = { input: 10, output: 5, cache_read: 0, cache_write: 0, cache_write_1h: 0 };

test.each([
  ['the captured WebSearch request', claudeCode210308WebSearchBody],
  ['a replayed hosted search turn with image and PDF tool results', claudeCodeHostedTurn],
])('forwards Claude Code %s unchanged with its betas and meters search', async (_name, body) => {
  const anthropic = { version: '2023-06-01', beta: 'claude-code-20250219,web-fetch-2025-09-10' };
  const metered = await forward('messages', body, anthropic);
  expect(received).toStrictEqual([
    {
      url: '/v1/messages',
      headers: {
        'x-api-key': 'operator-anthropic-key',
        authorization: undefined,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'claude-code-20250219,web-fetch-2025-09-10',
      },
      body: { ...body, service_tier: 'standard_only' },
    },
  ]);
  expect(metered).toStrictEqual({
    usage: { ...usage, hosted_tool_requests: 2 },
    model: 'claude-sonnet-5-5',
    tier: 'hosted_tool_use',
  });
});

test('forwards Codex live web search, its replayed call and images unchanged and meters search', async () => {
  const body = {
    ...codex0164FirstBody,
    tools: [...codex0164FirstBody.tools, codex0164WebSearchTool],
    input: [
      ...codex0164FirstBody.input,
      codex0164WebSearchCall,
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }],
      },
    ],
  };
  const metered = await forward('responses', body);
  expect(received).toStrictEqual([
    {
      url: '/v1/responses',
      headers: {
        'x-api-key': undefined,
        authorization: 'Bearer operator-openai-key',
        'anthropic-version': undefined,
        'anthropic-beta': undefined,
      },
      body,
    },
  ]);
  expect(metered).toStrictEqual({
    usage: { ...usage, hosted_tool_requests: 1 },
    model: 'gpt-5.5',
    tier: 'hosted_tool_use',
  });
});
