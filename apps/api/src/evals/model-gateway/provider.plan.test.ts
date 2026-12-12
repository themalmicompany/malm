import { Readable } from 'node:stream';
import type * as HttpClient from '@malm/http-client';
import { beforeEach, expect, test, vi } from 'vitest';
import { forwardPlanProvider, forwardProvider } from './provider.ts';
import { ModelError } from './limits.ts';

type Upstream = { status: number; headers: Record<string, string>; body: Readable };
type PlanRequest = {
  method: string;
  signal: AbortSignal;
  timeoutMs: number | null;
  body: string;
  maxRequestBytes: number;
  headers: Record<string, string>;
};
type HttpClient = (path: string, options: PlanRequest) => Promise<Upstream>;

const { request, createHttpClient } = vi.hoisted(() => {
  const request = vi.fn<HttpClient>();
  return { request, createHttpClient: vi.fn<(origin: string) => HttpClient>(() => request) };
});
vi.mock('@malm/http-client', async (importOriginal) => ({
  ...(await importOriginal<typeof HttpClient>()),
  createHttpClient,
}));

const bearer = 'Bearer fake-plan-bearer-sentinel';
const body = '{"model":"claude-sonnet-5-5","max_tokens":16,"messages":[]}';
const signal = new AbortController().signal;
const anthropicCredential = { authorization: bearer, 'anthropic-version': '2023-06-01' };

const upstream = (status: number, text: string, contentType = 'application/json'): Upstream => ({
  status,
  headers: { 'content-type': contentType },
  body: Readable.from([Buffer.from(text)]),
});

/** Resolve the refusal as a ModelError so the test asserts its stable code. */
const refusal = async (promise: Promise<unknown>): Promise<ModelError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ModelError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the model call to be refused.');
};

beforeEach(() => {
  vi.clearAllMocks();
});

test('a plan call goes only to the fixed Anthropic messages host with the caller header', async () => {
  request.mockResolvedValueOnce(upstream(200, '{"id":"message"}'));
  const response = await forwardPlanProvider('anthropic', {
    credential: {
      authorization: bearer,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'oauth-2025-04-20',
    },
    body: body,
    stream: false,
    signal,
  });
  expect(createHttpClient.mock.calls).toStrictEqual([['https://api.anthropic.com']]);
  expect(request.mock.calls).toStrictEqual([
    [
      '/v1/messages',
      {
        method: 'POST',
        signal,
        timeoutMs: null,
        body,
        maxRequestBytes: Buffer.byteLength(body),
        headers: {
          'content-type': 'application/json',
          authorization: bearer,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'oauth-2025-04-20',
        },
      },
    ],
  ]);
  expect(response.status).toStrictEqual(200);
  expect(response.contentType).toStrictEqual('application/json');
  response.body.destroy();
});

test('the plan request never adds an operator key, the grant header or a provider key', async () => {
  request.mockResolvedValueOnce(upstream(200, '{}'));
  await forwardPlanProvider('anthropic', {
    credential: anthropicCredential,
    body: body,
    stream: false,
    signal,
  });
  const headers = request.mock.calls[0]?.[1].headers;
  expect(headers).toStrictEqual({
    'content-type': 'application/json',
    authorization: bearer,
    'anthropic-version': '2023-06-01',
  });
  expect(Object.keys(headers ?? {})).not.toContain('x-api-key');
  expect(Object.keys(headers ?? {})).not.toContain('x-malm-model-grant');
  expect(JSON.stringify(request.mock.calls)).not.toContain('operator-key');
});

test('a ChatGPT plan call goes only to the fixed Codex responses host with the caller headers', async () => {
  request.mockResolvedValueOnce(upstream(200, '{"id":"response"}'));
  const responses = '{"model":"gpt-5.6-luna","input":[]}';
  const credential = { authorization: bearer, 'chatgpt-account-id': 'account-1' };
  const response = await forwardPlanProvider('openai', {
    credential: credential,
    body: responses,
    stream: false,
    signal,
  });
  expect(createHttpClient.mock.calls).toStrictEqual([['https://chatgpt.com']]);
  expect(request.mock.calls).toStrictEqual([
    [
      '/backend-api/codex/responses',
      {
        method: 'POST',
        signal,
        timeoutMs: null,
        body: responses,
        maxRequestBytes: Buffer.byteLength(responses),
        headers: { 'content-type': 'application/json', ...credential },
      },
    ],
  ]);
  response.body.destroy();
});

test('a ChatGPT plan usage limit becomes the plan rate-limit code without the upstream body', async () => {
  request.mockResolvedValueOnce(
    upstream(429, '{"error":{"type":"usage_limit_reached","plan_type":"free"}}'),
  );
  const error = await refusal(
    forwardPlanProvider('openai', {
      credential: { authorization: bearer, 'chatgpt-account-id': 'account-1' },
      body: '{"model":"gpt-5.6-luna"}',
      stream: false,
      signal,
    }),
  );
  expect(error.code).toStrictEqual('PLAN_RATE_LIMITED');
  expect(JSON.stringify(error)).not.toContain('usage_limit_reached');
});

test('a plan 401 becomes an actionable reconnect code without the upstream body', async () => {
  const leak = 'upstream-body-with-' + bearer;
  request.mockResolvedValueOnce(upstream(401, leak));
  const error = await refusal(
    forwardPlanProvider('anthropic', {
      credential: anthropicCredential,
      body: body,
      stream: false,
      signal,
    }),
  );
  expect(error.code).toStrictEqual('PLAN_AUTH_REJECTED');
  expect(`${error.message} ${String(error)}`).not.toContain('upstream-body');
  expect(JSON.stringify(error)).not.toContain(bearer);
});

test('a plan 429 becomes an actionable rate-limit code', async () => {
  request.mockResolvedValueOnce(upstream(429, '{"error":"limited"}'));
  const error = await refusal(
    forwardPlanProvider('anthropic', {
      credential: anthropicCredential,
      body: body,
      stream: false,
      signal,
    }),
  );
  expect(error.code).toStrictEqual('PLAN_RATE_LIMITED');
});

const route: {
  provider: 'anthropic' | 'openai';
  operation: 'messages';
  providerUrl: string;
  providerKey: string;
  allowedModels: string[];
} = {
  provider: 'anthropic',
  operation: 'messages',
  providerUrl: 'https://api.anthropic.com/v1/messages',
  providerKey: 'operator-key',
  allowedModels: ['claude-sonnet-5-5'],
};
const ordinary = (
  status: number,
  text: string,
  overrides: { headers?: Record<string, string>; route?: Partial<typeof route> } = {},
) => {
  const response = upstream(status, text);
  request.mockResolvedValueOnce({
    ...response,
    headers: { ...response.headers, ...overrides.headers },
  });
  return refusal(
    forwardProvider({ ...route, ...overrides.route }, { body, stream: false, signal }),
  );
};

test('a rejected operator key fails at once without echoing the upstream message', async () => {
  const error = await ordinary(401, '{"error":{"message":"bad operator-key sk-***abcd"}}');
  expect(error.code).toStrictEqual('MODEL_PROVIDER_AUTH_REJECTED');
  expect(error.provider).toStrictEqual({
    status: 401,
    message:
      'The model provider rejected the configured API key (HTTP 401). Check ANTHROPIC_API_KEY, then run malm server down and malm server up.',
  });
  expect(error.provider?.message).toContain('ANTHROPIC_API_KEY');
  expect(JSON.stringify(error.provider)).not.toContain('operator-key');
});

test('a 403 says the key lacks permission and names no key variable as invalid', async () => {
  const error = await ordinary(403, '{"error":{"message":"no access"}}', {
    route: { provider: 'openai' },
  });
  expect(error.code).toStrictEqual('MODEL_PROVIDER_PERMISSION_DENIED');
  expect(error.provider).toStrictEqual({
    status: 403,
    message:
      'The configured API key lacks permission for this model or workspace (HTTP 403). Use a key with access, then run malm server down and malm server up.',
  });
});

test('the 401 hint names the variable of the configured provider', async () => {
  const error = await ordinary(401, '{}', { route: { provider: 'openai' } });
  expect(error.provider?.message).toContain('OPENAI_API_KEY');
});

test.each([
  ['credit_balance_exhausted'],
  ['organization_spend_limit_exceeded'],
  ['project_spend_limit_exceeded'],
  ['api_key_spend_limit_exceeded'],
  ['organization_usage_limit_exceeded'],
])('OpenAI billing code %s is credit exhausted', async (code) => {
  const error = await ordinary(
    429,
    JSON.stringify({ error: { message: 'billing', type: 'billing_error', code } }),
    { route: { provider: 'openai' } },
  );
  expect(error.code).toStrictEqual('MODEL_PROVIDER_CREDIT_EXHAUSTED');
});

test('insufficient_quota is credit exhausted as error.type alone', async () => {
  const error = await ordinary(429, '{"error":{"message":"quota","type":"insufficient_quota"}}', {
    route: { provider: 'openai' },
  });
  expect(error.code).toStrictEqual('MODEL_PROVIDER_CREDIT_EXHAUSTED');
});

test('Anthropic spend limits are credit exhausted, but a 429 with retry-after is not', async () => {
  const workspace = await ordinary(
    400,
    '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified workspace API usage limits. You will regain access on 2027-01-01."}}',
  );
  expect(workspace.code).toStrictEqual('MODEL_PROVIDER_CREDIT_EXHAUSTED');
  const cap = await ordinary(
    429,
    '{"type":"error","error":{"type":"rate_limit_error","message":"You have reached your API usage limits"}}',
  );
  expect(cap.code).toStrictEqual('MODEL_PROVIDER_CREDIT_EXHAUSTED');
  const limited = await ordinary(
    429,
    '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}',
    { headers: { 'retry-after': '5' } },
  );
  expect(limited.code).toStrictEqual('MODEL_UNAVAILABLE');
  // A proxy may strip retry-after; an ordinary rate limit must still retry.
  const stripped = await ordinary(
    429,
    '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}',
  );
  expect(stripped.code).toStrictEqual('MODEL_UNAVAILABLE');
});

test('credit text beyond the 4 KiB error-body limit falls back to the retryable refusal', async () => {
  const padded = `{"error":{"message":"${'x'.repeat(5000)} credit balance is too low"}}`;
  expect((await ordinary(400, padded)).code).toStrictEqual('MODEL_UNAVAILABLE');
});

test('a stalled error body times out into the retryable refusal', async () => {
  vi.useFakeTimers();
  try {
    request.mockResolvedValueOnce({
      status: 503,
      headers: { 'content-type': 'text/plain' },
      body: new Readable({ read: () => undefined }),
    });
    const pending = refusal(forwardProvider(route, { body, stream: false, signal }));
    await vi.advanceTimersByTimeAsync(3500);
    expect((await pending).code).toStrictEqual('MODEL_UNAVAILABLE');
  } finally {
    vi.useRealTimers();
  }
});

test('exhausted credit is classified for Anthropic, OpenAI and DeepSeek bodies', async () => {
  const anthropic = await ordinary(
    400,
    '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
  );
  expect(anthropic.code).toStrictEqual('MODEL_PROVIDER_CREDIT_EXHAUSTED');
  expect(anthropic.provider).toStrictEqual({
    status: 400,
    message: 'Your credit balance is too low to access the Anthropic API.',
  });
  const openai = await ordinary(
    429,
    '{"error":{"message":"You exceeded your current quota.","type":"insufficient_quota","code":"insufficient_quota"}}',
  );
  expect(openai.code).toStrictEqual('MODEL_PROVIDER_CREDIT_EXHAUSTED');
  expect((await ordinary(402, '{"error":{"message":"Insufficient Balance"}}')).code).toStrictEqual(
    'MODEL_PROVIDER_CREDIT_EXHAUSTED',
  );
});

test('an untrusted credit message is redacted, stripped of control characters and capped', async () => {
  const hostile = `credit balance is too low operator-key\u0007${'x'.repeat(3000)}`;
  const error = await ordinary(400, JSON.stringify({ error: { message: hostile } }));
  expect(error.code).toStrictEqual('MODEL_PROVIDER_CREDIT_EXHAUSTED');
  const message = error.provider?.message ?? '';
  expect(message.length).toBeLessThanOrEqual(200);
  expect(message).not.toContain('operator-key');
  expect(message).not.toContain('\u0007');
});

test.each([
  [529, '{"error":{"type":"overloaded_error","message":"Overloaded"}}'],
  [503, 'upstream unavailable'],
  [400, '{"error":{"type":"invalid_request_error","message":"bad field"}}'],
])('upstream %i stays the retryable generic refusal', async (status, text) => {
  const error = await ordinary(status, text);
  expect(error.code).toStrictEqual('MODEL_UNAVAILABLE');
  expect(error.provider).toStrictEqual(undefined);
});
