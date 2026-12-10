import { expect, test } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { observeUsage } from './usage.ts';
import { forwardProvider } from './provider.ts';
import { prepareModelBody } from './protocols/prepare.ts';

test('Messages merges cumulative usage across arbitrarily split SSE chunks without double counting', () => {
  const observer = observeUsage('messages', true);
  const events = [
    {
      type: 'message_start',
      message: {
        model: 'claude',
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 7,
          cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 3 },
        },
      },
    },
    { type: 'message_delta', usage: { output_tokens: 2 } },
    { type: 'message_delta', usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
    .map((data) => `data: ${JSON.stringify(data)}\r\n\r\n`)
    .join('');
  const bytes = Buffer.from(events);
  for (let i = 0; i < bytes.length; i += 7) {
    observer.chunk(bytes.subarray(i, i + 7));
  }
  expect(observer.finish(true)).toStrictEqual({
    usage: { input: 10, output: 5, cache_read: 20, cache_write: 4, cache_write_1h: 3 },
    model: 'claude',
    tier: null,
  });
});

// Hosted search fees have no token rate: count them and leave the call unpriced.
test.each([
  [
    'messages',
    [
      { type: 'message_start', message: { model: 'claude', usage: { input_tokens: 10 } } },
      {
        type: 'message_delta',
        usage: {
          output_tokens: 5,
          server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
        },
      },
      { type: 'message_stop' },
    ],
  ],
  [
    'responses',
    [
      { type: 'response.output_item.done', item: { type: 'web_search_call', id: 'ws_1' } },
      {
        type: 'response.completed',
        response: {
          model: 'gpt',
          status: 'completed',
          service_tier: 'default',
          output: [
            { type: 'web_search_call', id: 'ws_1' },
            { type: 'web_search_call', id: 'ws_2' },
            { type: 'web_search_call', id: 'ws_3' },
            { type: 'message', content: [] },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ],
  ],
] as const)('%s counts hosted tool requests and leaves the call unpriced', (operation, events) => {
  const observer = observeUsage(operation, true);
  observer.chunk(Buffer.from(events.map((data) => `data: ${JSON.stringify(data)}\n\n`).join('')));
  expect(observer.finish(true)).toStrictEqual({
    usage: {
      input: 10,
      output: 5,
      cache_read: 0,
      cache_write: 0,
      cache_write_1h: 0,
      hosted_tool_requests: 3,
    },
    model: operation === 'messages' ? 'claude' : 'gpt',
    tier: 'hosted_tool_use',
  });
});

test.each(['chat-completions', 'responses'] as const)(
  '%s separates cached input and keeps reasoning inside output totals',
  (operation) => {
    const observer = observeUsage(operation, false);
    observer.chunk(
      Buffer.from(
        JSON.stringify(
          operation === 'responses'
            ? {
                model: 'gpt',
                service_tier: 'default',
                usage: {
                  input_tokens: 100,
                  output_tokens: 25,
                  input_tokens_details: { cached_tokens: 30 },
                  output_tokens_details: { reasoning_tokens: 20 },
                },
              }
            : {
                model: 'flash',
                usage: { prompt_tokens: 100, completion_tokens: 25, prompt_cache_hit_tokens: 30 },
              },
        ),
      ),
    );
    expect(observer.finish(true)).toStrictEqual({
      usage: { input: 70, output: 25, cache_read: 30, cache_write: 0, cache_write_1h: 0 },
      model: operation === 'responses' ? 'gpt' : 'flash',
      tier: operation === 'responses' ? 'default' : null,
    });
  },
);

test('interruptions, missing final events, invalid counters and missing usage stay unknown', () => {
  for (const value of [
    { stream: false, complete: false, body: '{"usage":{"input_tokens":1,"output_tokens":2}}' },
    {
      stream: true,
      complete: true,
      body: 'data: {"usage":{"input_tokens":1,"output_tokens":2}}\n\n',
    },
    { stream: false, complete: true, body: '{"usage":{"input_tokens":-1,"output_tokens":2}}' },
    { stream: false, complete: true, body: '{}' },
  ]) {
    const observer = observeUsage('responses', value.stream);
    observer.chunk(Buffer.from(value.body));
    expect(observer.finish(value.complete)).toStrictEqual({ usage: null, model: null, tier: null });
  }
});

test('streaming Chat Completions always requests usage without changing the selected model', () => {
  const scope = {
    worker_id: '60000000-0000-4000-8000-000000000001',
    token_version: 1,
    execution_id: '60000000-0000-4000-8000-000000000002',
    request_id: '60000000-0000-4000-8000-000000000003',
    owner_epoch: 1,
    trial_id: 'trial',
    attempt: 1,
    provider: 'deepseek' as const,
    operation: 'chat-completions' as const,
    model: 'flash',
  };
  const result = prepareModelBody(
    Buffer.from(
      JSON.stringify({
        model: 'flash',
        stream: true,
        messages: [{ role: 'user', content: 'Synthetic' }],
        stream_options: { include_usage: false },
      }),
    ),
    scope,
  );
  expect(JSON.parse(result.body)).toStrictEqual({
    model: 'flash',
    stream: true,
    messages: [{ role: 'user', content: 'Synthetic' }],
    stream_options: { include_usage: true },
    max_tokens: 4096,
  });
});

test('Codex Luna tool declarations pass the gateway unchanged', () => {
  const request = {
    model: 'gpt-6-luna',
    input: [
      {
        type: 'additional_tools',
        role: 'developer',
        tools: [{ type: 'function', name: 'read_flag', parameters: {} }],
      },
      {
        type: 'message',
        role: 'assistant',
        phase: 'commentary',
        content: [{ type: 'output_text', text: 'Checking the flag.', logprobs: [] }],
      },
      {
        type: 'custom_tool_call_output',
        call_id: 'call_read_flag',
        output: [{ type: 'input_text', text: 'Flag is disabled.' }],
      },
      {
        type: 'function_call',
        namespace: 'clock',
        name: 'sleep',
        arguments: '{}',
        call_id: 'call_sleep',
      },
      {
        type: 'function_call_output',
        call_id: 'call_sleep',
        output: 'Done',
      },
    ],
    reasoning: { effort: 'medium', context: 'all_turns' },
  };
  const scope = {
    worker_id: '60000000-0000-4000-8000-000000000001',
    token_version: 1,
    execution_id: '60000000-0000-4000-8000-000000000002',
    request_id: '60000000-0000-4000-8000-000000000003',
    owner_epoch: 1,
    trial_id: 'trial',
    attempt: 1,
    provider: 'openai' as const,
    operation: 'responses' as const,
    model: request.model,
  };
  const prepare = (body: unknown) => prepareModelBody(Buffer.from(JSON.stringify(body)), scope);
  expect(JSON.parse(prepare(request).body)).toStrictEqual({
    ...request,
    stream: false,
    store: false,
  });
  expect(JSON.parse(prepare({ ...request, max_output_tokens: 65_537 }).body)).toStrictEqual({
    ...request,
    stream: false,
    store: false,
    max_output_tokens: 65_537,
  });
});

test.each([false, true])(
  'forwarding settles accounting once, including cancellation=%s',
  async (cancel) => {
    const body = 'data: {"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\ndata: [DONE]\n\n';
    const server = createServer((request, response) => {
      request.resume();
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (cancel) {
        response.write('data: {"choices":[]}\n\n');
      } else {
        response.end(body);
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    expect.assert(address && typeof address !== 'string');
    const reports: unknown[] = [];
    const observer = observeUsage('chat-completions', true);
    const controller = new AbortController();
    try {
      const response = await forwardProvider(
        {
          provider: 'deepseek',
          operation: 'chat-completions',
          providerUrl: `http://127.0.0.1:${String(address.port)}/v1/chat/completions`,
          providerKey: 'synthetic',
          allowedModels: ['flash'],
        },
        '{}',
        { stream: true },
        controller.signal,
        {
          chunk: observer.chunk,
          finish: (complete) => {
            reports.push(observer.finish(complete));
            return Promise.resolve();
          },
        },
      );
      const chunks: Buffer[] = [];
      const read = async () => {
        for await (const chunk of response.body) {
          const value: unknown = chunk;
          expect.assert(value instanceof Uint8Array);
          chunks.push(Buffer.from(value));
          if (cancel) {
            controller.abort();
          }
        }
      };
      if (cancel) {
        await expect(read()).rejects.toThrow();
      } else {
        await read();
        expect(Buffer.concat(chunks).toString()).toBe(body);
      }
      expect(reports).toStrictEqual([
        {
          usage: cancel
            ? null
            : { input: 4, output: 2, cache_read: 0, cache_write: 0, cache_write_1h: 0 },
          model: null,
          tier: null,
        },
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
  },
);
