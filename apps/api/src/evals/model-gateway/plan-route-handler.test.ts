import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { apiErrorResponseSchema } from '@malm/contracts';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { openDatabase } from '../../database/connection.ts';
import type { Database } from '../../database/connection.ts';
import { createModelGateway } from './gateway.ts';
import { controllerModelScopeSchema } from './gateway.schema.ts';
import { ModelError } from './limits.ts';

const anyFunction: unknown = expect.any(Function);
const anySignal: unknown = expect.any(AbortSignal);
const host = vi.hoisted(() => ({
  resolve: vi.fn<(pool: unknown, nonce: string) => Promise<unknown>>(),
  attempt: vi.fn<(pool: unknown, scope: unknown, work: () => Promise<void>) => Promise<unknown>>(),
  begin: vi.fn<(pool: unknown, claims: unknown) => Promise<() => Promise<void>>>(),
  plan: vi.fn<
    (
      provider: string,
      request: {
        credential: Record<string, string>;
        body: string;
        stream: boolean;
        signal: AbortSignal;
      },
    ) => Promise<{ status: number; contentType: string; body: Readable }>
  >(),
  forward: vi.fn<() => Promise<never>>(),
}));

vi.mock('./controller.ts', () => ({
  resolveControllerModelNonce: host.resolve,
  withControllerModelAttempt: host.attempt,
}));
vi.mock('./metering.ts', () => ({
  beginModelCall: host.begin,
}));
vi.mock('./provider.ts', () => ({
  forwardPlanProvider: host.plan,
  forwardProvider: host.forward,
}));

import { buildModelGatewayServer } from './server.ts';

const bearer = 'Bearer fake-plan-bearer-sentinel';
const grant = 'plan-nonce';
const body =
  '{"model":"claude-sonnet-5-5","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}';
const execute = promisify(execFile);
/** Mocked check and upstream call order, to pin the attempt check before forwarding. */
const order: string[] = [];

const pool = openDatabase('postgresql://malm:fixture@127.0.0.1:1/malm_plan_route_test');
const scope = controllerModelScopeSchema.parse({
  runtime: 'kubernetes_v1',
  org_id: '00000000-0000-4000-8000-000000000001',
  execution_id: '00000000-0000-4000-8000-000000000002',
  request_id: '00000000-0000-4000-8000-000000000003',
  controller_id: '00000000-0000-4000-8000-000000000004',
  controller_epoch: 1,
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  purpose: 'task',
  provider: 'anthropic',
  operation: 'messages',
  model: 'claude-sonnet-5-5',
  plan_auth: true,
});
const gateway = createModelGateway(
  pool,
  {
    signingKey: 's'.repeat(32),
    providers: [
      {
        provider: 'anthropic',
        operation: 'messages',
        providerUrl: 'https://api.anthropic.com/v1/messages',
        providerKey: 'operator-key',
        allowedModels: ['claude-sonnet-5-5'],
      },
    ],
  },
  { controllerPool: pool },
);

let directory: string;
let ca: Buffer;
const servers: Awaited<ReturnType<typeof buildModelGatewayServer>>[] = [];
const readinessPools: Database[] = [];
const readinessPool = (name: string) => {
  const database = openDatabase(`postgresql://malm:fixture@127.0.0.1:1/malm_readiness_${name}`);
  readinessPools.push(database);
  return database;
};
let output: string[] = [];
const spies: { mockRestore(): void }[] = [];

const start = async (
  localPlanSecrets: boolean,
  options: { pool?: Database; modelPool?: Database } = {},
) => {
  const api = await buildModelGatewayServer({
    tls: { key: await readFile(join(directory, 'key.pem')), cert: ca },
    gateway,
    localPlanSecrets,
    logger: true,
    ...options,
  });
  servers.push(api);
  await api.listen({ host: '127.0.0.1', port: 0 });
  const address = api.server.address();
  if (!address || typeof address === 'string') {
    throw new Error('The test server has no TCP address.');
  }
  return address.port;
};

const get = (port: number, path: string): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const outgoing = request(
      { hostname: '127.0.0.1', port, path, method: 'GET', ca },
      (response) => {
        let text = '';
        response.on('data', (chunk: Buffer) => {
          text += chunk.toString();
        });
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, body: text });
        });
        response.on('error', reject);
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });

const post = (
  port: number,
  headers: Record<string, string>,
  { path = '/v1/messages', payload = body }: { path?: string; payload?: string } = {},
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const outgoing = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        ca,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (response) => {
        let text = '';
        response.on('data', (chunk: Buffer) => {
          text += chunk.toString();
        });
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, body: text });
        });
        response.on('error', reject);
      },
    );
    outgoing.on('error', reject);
    outgoing.end(payload);
  });

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'malm-plan-route-'));
  await execute('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    join(directory, 'key.pem'),
    '-out',
    join(directory, 'cert.pem'),
    '-days',
    '1',
    '-subj',
    '/CN=127.0.0.1',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
  ]);
  ca = await readFile(join(directory, 'cert.pem'));
  const capture = (chunk: string | Uint8Array): boolean => {
    output.push(String(chunk));
    return true;
  };
  spies.push(
    vi.spyOn(process.stdout, 'write').mockImplementation(capture),
    vi.spyOn(process.stderr, 'write').mockImplementation(capture),
  );
}, 30000);

beforeEach(() => {
  output = [];
  order.length = 0;
  vi.clearAllMocks();
  host.resolve.mockResolvedValue(scope);
  host.attempt.mockImplementation((_pool, _scope, work) => {
    order.push('check');
    return work();
  });
  host.begin.mockResolvedValue(() => Promise.resolve());
  host.plan.mockImplementation(() => {
    order.push('upstream');
    return Promise.resolve({
      status: 200,
      contentType: 'application/json',
      body: Readable.from([Buffer.from('{"id":"message"}')]),
    });
  });
});

/** One whole error body: the handler adds only a request ID the test cannot predict. */
const expectRefusal = (
  response: { status: number; body: string },
  expected: { status: number; code: string; message: string; hint: string },
) => {
  expect(response.status).toStrictEqual(expected.status);
  const body = apiErrorResponseSchema.parse(JSON.parse(response.body));
  expect(body).toStrictEqual({
    error: {
      code: expected.code,
      message: expected.message,
      retryable: false,
      request_id: body.error.request_id,
      hint: expected.hint,
    },
  });
};

afterAll(async () => {
  for (const spy of spies) {
    spy.mockRestore();
  }
  await Promise.all(servers.map((api) => api.close()));
  await pool.$client.end();
  await Promise.all(readinessPools.map((database) => database.$client.end()));
  await rm(directory, { recursive: true, force: true });
});

test('the handler refuses the plan route while the setting is off', async () => {
  const port = await start(false);
  const response = await post(port, { authorization: bearer, 'x-malm-model-grant': grant });
  expectRefusal(response, {
    status: 400,
    code: 'TRIAL_PLAN_UNSUPPORTED',
    message: 'Plan forwarding is disabled; start the local server with malm server up.',
    hint: 'Correct the request fields or upload size indicated by this error before submitting again.',
  });
  expect(host.plan).not.toHaveBeenCalled();
  expect(response.body).not.toContain(bearer);
  expect(output.join('')).not.toContain(bearer);
});

test('the handler forwards the caller header and trial grant unchanged on the plan route', async () => {
  const port = await start(true);
  const response = await post(port, {
    authorization: bearer,
    'x-malm-model-grant': grant,
    'anthropic-beta': 'oauth-2025-04-20',
  });
  expect(response.status).toStrictEqual(200);
  expect(host.forward).not.toHaveBeenCalled();
  expect(host.plan).toHaveBeenCalledTimes(1);
  const call = host.plan.mock.calls[0];
  expect(host.resolve.mock.calls[0]?.[1]).toStrictEqual(grant);
  expect(call).toStrictEqual([
    'anthropic',
    {
      credential: {
        authorization: bearer,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
      },
      body,
      stream: false,
      signal: anySignal,
      accounting: { chunk: anyFunction, finish: anyFunction },
    },
  ]);
  // The stored call row is built only from the grant scope, never the header.
  expect(host.begin.mock.calls[0]?.[1]).toStrictEqual(scope);
  expect(JSON.stringify(host.begin.mock.calls)).not.toContain(bearer);
  expect(response.body).not.toContain(bearer);
  expect(output.join('')).not.toContain(bearer);
  // The attempt check runs before any upstream call.
  expect(order).toStrictEqual(['check', 'upstream']);
});

test('a plan request without a bearer is refused with a stable code', async () => {
  const port = await start(true);
  const response = await post(port, { 'x-malm-model-grant': grant });
  expectRefusal(response, {
    status: 401,
    code: 'MODEL_GRANT_INVALID',
    message: 'A plan bearer credential is required.',
    hint: 'Read the current assignment and obtain a grant for that authorized attempt. Do not reuse a stale grant.',
  });
  expect(host.plan).not.toHaveBeenCalled();
  expect(output.join('')).not.toContain(bearer);
});

test('the handler forwards a Codex ChatGPT plan call with its account on the responses route', async () => {
  host.resolve.mockResolvedValue({
    ...scope,
    provider: 'openai',
    operation: 'responses',
    model: 'gpt-5.6-luna',
  });
  const responses = '{"model":"gpt-5.6-luna","input":[],"stream":true}';
  const port = await start(true);
  const response = await post(
    port,
    { authorization: bearer, 'x-malm-model-grant': grant, 'chatgpt-account-id': 'account-1' },
    { path: '/v1/responses', payload: responses },
  );
  expect(response.status).toStrictEqual(200);
  expect(host.forward).not.toHaveBeenCalled();
  expect(host.plan.mock.calls[0]).toStrictEqual([
    'openai',
    {
      credential: { authorization: bearer, 'chatgpt-account-id': 'account-1' },
      body: responses,
      stream: true,
      signal: anySignal,
      accounting: { chunk: anyFunction, finish: anyFunction },
    },
  ]);
  expect(output.join('')).not.toContain(bearer);
});

test('an upstream plan rejection keeps its stable code and hides the bearer', async () => {
  host.plan.mockRejectedValueOnce(new ModelError('PLAN_AUTH_REJECTED'));
  const port = await start(true);
  const response = await post(port, { authorization: bearer, 'x-malm-model-grant': grant });
  expectRefusal(response, {
    status: 401,
    code: 'PLAN_AUTH_REJECTED',
    message: 'Request could not be processed.',
    hint: 'Reconnect the plan with malm ai-providers add claude-plan, or run codex login for the ChatGPT plan, then run the evaluation again.',
  });
  expect(response.body).not.toContain(bearer);
});

test('a provider credit refusal reaches the agent with its status and sanitized message', async () => {
  host.plan.mockRejectedValueOnce(
    new ModelError('MODEL_PROVIDER_CREDIT_EXHAUSTED', {
      provider: { status: 400, message: 'Your credit balance is too low.' },
    }),
  );
  const port = await start(true);
  const response = await post(port, { authorization: bearer, 'x-malm-model-grant': grant });
  expect(response.status).toStrictEqual(402);
  const body = apiErrorResponseSchema.parse(JSON.parse(response.body));
  expect(body).toStrictEqual({
    error: {
      code: 'MODEL_PROVIDER_CREDIT_EXHAUSTED',
      message: 'Your credit balance is too low.',
      retryable: false,
      request_id: body.error.request_id,
      hint: 'The provider account has no credit or quota. Add credit or use another key, then run malm server down and malm server up; retrying will not help.',
      details: { provider_status: 400 },
    },
  });
});

test('the trial-facing port does not serve metrics', async () => {
  const port = await start(false);
  const response = await get(port, '/metrics');
  expect(response.status).toBe(404);
  expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'NOT_FOUND' } });
});

test('readiness checks the main pool even when a model pool is set', async () => {
  const main = readinessPool('main');
  const model = readinessPool('model');
  const result = { command: 'SELECT', rowCount: 0, oid: 0, fields: [] };
  const execute = vi.spyOn(main, 'execute').mockResolvedValue({ ...result, rows: [] });
  const role = vi.spyOn(model, 'execute').mockResolvedValue({ ...result, rows: [{ safe: true }] });
  const port = await start(false, { pool: main, modelPool: model });
  expect((await get(port, '/health/ready')).status).toBe(200);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(role).toHaveBeenCalledTimes(1);
});

test('readiness fails when the main pool is unreachable even if the model role passes', async () => {
  const main = readinessPool('main');
  const model = readinessPool('model');
  vi.spyOn(main, 'execute').mockRejectedValue(new Error('main pool down'));
  const role = vi.spyOn(model, 'execute').mockResolvedValue({
    command: 'SELECT',
    rowCount: 0,
    oid: 0,
    fields: [],
    rows: [{ safe: true }],
  });
  const port = await start(false, { pool: main, modelPool: model });
  expect((await get(port, '/health/ready')).status).toBe(503);
  expect(role).toHaveBeenCalledTimes(1);
});
