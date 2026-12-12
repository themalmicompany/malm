import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterAll, expect, test, vi } from 'vitest';
import { openDatabase } from '../../database/connection.ts';
import { createModelGateway } from './gateway.ts';
import { ModelError } from './limits.ts';
import { controllerModelScopeSchema } from './gateway.schema.ts';

const host = vi.hoisted(() => ({
  resolve: vi.fn<(pool: unknown, nonce: string) => Promise<unknown>>(),
  attempt: vi.fn<(pool: unknown, scope: unknown, work: () => Promise<void>) => Promise<unknown>>(),
  plan: vi.fn<() => Promise<unknown>>(),
}));

vi.mock('./controller.ts', () => ({
  resolveControllerModelNonce: host.resolve,
  withControllerModelAttempt: host.attempt,
}));
vi.mock('./metering.ts', () => ({
  beginModelCall: () => Promise.resolve(() => Promise.resolve()),
}));
vi.mock('./provider.ts', () => ({
  forwardPlanProvider: host.plan,
  forwardProvider: vi.fn(),
}));

const nonce = randomBytes(32).toString('base64url');

const claudeCredential = {
  operation: 'messages' as const,
  authorization: 'Bearer fake-plan-bearer',
  version: '2023-06-01',
};
const chatgptCredential = {
  operation: 'responses' as const,
  authorization: 'Bearer fake-chatgpt-bearer',
  accountId: 'account-1',
};

const scope = (plan: boolean, route: Record<string, string> = {}) =>
  controllerModelScopeSchema.parse({
    runtime: 'kubernetes_v1',
    org_id: randomUUID(),
    execution_id: randomUUID(),
    request_id: randomUUID(),
    controller_id: randomUUID(),
    controller_epoch: 1,
    trial_id: 'scenario-0-coding-agent-0-repeat-1',
    attempt: 1,
    purpose: 'task',
    provider: 'anthropic',
    operation: 'messages',
    model: 'claude-sonnet-5-5',
    ...route,
    ...(plan ? { plan_auth: true } : {}),
  });
const chatgptRoute = { provider: 'openai', operation: 'responses', model: 'gpt-5.6-luna' };

const pool = openDatabase('postgresql://malm:fixture@127.0.0.1:1/malm_plan_test');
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

afterAll(async () => {
  await pool.$client.end();
});

test('a normal API-key grant is refused on the plan route', async () => {
  host.resolve.mockResolvedValue(scope(false));
  const error = await refusal(
    gateway.forwardPlan(nonce, Readable.from([Buffer.from('{}')]), {
      credential: claudeCredential,
      signal: new AbortController().signal,
    }),
  );
  expect(error.code).toStrictEqual('MODEL_SCOPE_INVALID');
  expect(host.attempt).not.toHaveBeenCalled();
});

test('a plan grant is refused on the ordinary grant route', async () => {
  host.resolve.mockResolvedValue(scope(true));
  const error = await refusal(
    gateway.forward(nonce, Readable.from([Buffer.from('{}')]), {
      signal: new AbortController().signal,
      operation: 'messages',
    }),
  );
  expect(error.code).toStrictEqual('MODEL_SCOPE_INVALID');
  expect(host.attempt).not.toHaveBeenCalled();
});

test('a cancelled or finished execution refuses its plan grant before forwarding', async () => {
  const plan = scope(true);
  host.resolve.mockResolvedValue(plan);
  host.attempt.mockRejectedValueOnce(new ModelError('MODEL_SCOPE_INVALID'));
  const error = await refusal(
    gateway.forwardPlan(nonce, Readable.from([Buffer.from('{"model":"claude-sonnet-5-5"}')]), {
      credential: claudeCredential,
      signal: new AbortController().signal,
    }),
  );
  expect(error.code).toStrictEqual('MODEL_SCOPE_INVALID');
  expect(host.attempt).toHaveBeenCalledTimes(1);
  expect(host.attempt.mock.calls[0]?.[1]).toStrictEqual(plan);
  expect(host.attempt.mock.calls[0]?.[2]).toBeInstanceOf(Function);
});

test('a plan grant never reaches another plan, operation or model', async () => {
  host.attempt.mockImplementation((_pool, _scope, work) => work());
  host.plan.mockClear();
  // A Claude plan grant presented with a ChatGPT credential, and the reverse.
  for (const [grant, credential] of [
    [scope(true), chatgptCredential],
    [scope(true, chatgptRoute), claudeCredential],
  ] as const) {
    host.resolve.mockResolvedValue(grant);
    const error = await refusal(
      gateway.forwardPlan(nonce, Readable.from([Buffer.from('{"model":"gpt-5.6-luna"}')]), {
        credential: credential,
        signal: new AbortController().signal,
      }),
    );
    expect(error.code).toStrictEqual('MODEL_SCOPE_INVALID');
  }
  host.resolve.mockResolvedValue(scope(true, chatgptRoute));
  const model = await refusal(
    gateway.forwardPlan(nonce, Readable.from([Buffer.from('{"model":"gpt-5.5"}')]), {
      credential: chatgptCredential,
      signal: new AbortController().signal,
    }),
  );
  expect(model.code).toStrictEqual('MODEL_BODY_INVALID');
  expect(host.plan).not.toHaveBeenCalled();
});
