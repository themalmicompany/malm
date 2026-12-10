import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { openDatabase } from '../../database/connection.ts';
import { createModelGateway } from './gateway.ts';
import { buildModelGatewayServer } from './server.ts';
import { controllerModelScopeSchema } from './gateway.schema.ts';
import { claudeCode210308WebSearchBody } from './fixtures/claude-code-2.1.308-body.ts';
import { codex0164FirstBody } from './fixtures/codex-0.164.0-body.ts';
import {
  codex0164WebSearchCall,
  codex0164WebSearchTool,
} from './fixtures/codex-0.164.0-web-search.ts';

const orgId = randomUUID();
const host = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<{ scope: unknown; redis_run_id: string }>>(),
}));
vi.mock('./controller.ts', () => ({
  resolveControllerModelNonce: host.resolve,
  withControllerModelAttempt: vi.fn(),
}));
vi.mock('./redis.ts', () => ({ requireModelRedis: () => Promise.resolve('a'.repeat(40)) }));
vi.mock('./metering.ts', () => ({
  beginModelCall: () => Promise.resolve(() => Promise.resolve()),
}));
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
      usage: { output_tokens: 5, server_tool_use: { web_search_requests: 1 } },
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
// Anthropic's own answer to a body over its request size limit.
const tooLarge = JSON.stringify({
  type: 'error',
  error: {
    type: 'request_too_large',
    message: 'Request exceeds the maximum allowed number of bytes.',
  },
});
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
    if (body.includes('oversized')) {
      response.writeHead(413, { 'content-type': 'application/json' });
      response.end(tooLarge);
      return;
    }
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
const execute = promisify(execFile);
let directory: string;
let api: Awaited<ReturnType<typeof buildModelGatewayServer>>;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'malm-passthrough-'));
  await execute('openssl', [
    ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1'],
    ...['-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem')],
  ]);
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  expect.assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${String(address.port)}`;
  const gateway = createModelGateway(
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
  api = await buildModelGatewayServer({
    gateway,
    tls: {
      key: await readFile(join(directory, 'key.pem')),
      cert: await readFile(join(directory, 'cert.pem')),
    },
  });
}, 30000);
afterAll(async () => {
  await api.close();
  await rm(directory, { recursive: true, force: true });
  provider.close();
  redis.disconnect();
  await pool.$client.end();
});

const forward = async (
  operation: 'messages' | 'responses',
  body: unknown,
  headers: Record<string, string> = {},
) => {
  received = [];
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
  const response = await api.inject({
    method: 'POST',
    url: `/v1/${operation}`,
    headers: { 'content-type': 'application/json', authorization: 'Bearer nonce', ...headers },
    payload: JSON.stringify(body),
  });
  return {
    status: response.statusCode,
    type: response.headers['content-type'],
    body: response.body,
  };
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

test.each([
  ['the captured WebSearch request', claudeCode210308WebSearchBody],
  ['a replayed hosted search turn with image and PDF tool results', claudeCodeHostedTurn],
])('forwards Claude Code %s unchanged with its betas', async (_name, body) => {
  const response = await forward('messages', body, {
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'claude-code-20250219,web-fetch-2025-09-10',
  });
  expect(response).toStrictEqual({
    status: 200,
    type: 'text/event-stream',
    body: replies['/v1/messages'],
  });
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
});

test('forwards Codex live web search, its replayed call and images unchanged', async () => {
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
  const response = await forward('responses', body);
  expect(response).toStrictEqual({
    status: 200,
    type: 'text/event-stream',
    body: replies['/v1/responses'],
  });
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
});

test('passes the provider 413 through unchanged', async () => {
  const body = {
    ...claudeCode210308WebSearchBody,
    messages: [{ role: 'user', content: 'oversized' }],
  };
  expect(await forward('messages', body)).toStrictEqual({
    status: 413,
    type: 'application/json',
    body: tooLarge,
  });
  expect(received).toHaveLength(1);
});

// Accepted risk: every organization shares the operator key, so these
// provider file and container IDs are forwarded like any other field.
const fileImage = { type: 'image', source: { type: 'file', file_id: 'file_1' } };
test.each([
  [
    'messages',
    'provider file, container upload and container references',
    {
      ...claudeCode210308WebSearchBody,
      container: 'container_1',
      messages: [
        {
          role: 'user',
          content: [fileImage, { type: 'container_upload', file_id: 'file_2' }],
        },
      ],
    },
  ],
  [
    'responses',
    'an input image by file id and a code interpreter container',
    {
      ...codex0164FirstBody,
      tools: [{ type: 'code_interpreter', container: 'cntr_1' }],
      input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'file-1' }] }],
    },
  ],
] as const)('forwards %s %s unchanged', async (operation, _name, body) => {
  expect((await forward(operation, body)).status).toBe(200);
  expect(received.map(({ body: sent }) => sent)).toStrictEqual([
    operation === 'messages' ? { ...body, service_tier: 'standard_only' } : body,
  ]);
});
