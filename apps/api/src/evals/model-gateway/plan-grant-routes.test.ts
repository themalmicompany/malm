import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Redis } from 'ioredis';
import { afterAll, expect, test, vi } from 'vitest';
import { openDatabase } from '../../database/connection.ts';
import { createModelGateway } from './gateway.ts';
import { ModelError } from './limits.ts';
import { controllerModelScopeSchema } from './gateway.schema.ts';

const host = vi.hoisted(() => ({
  resolve:
    vi.fn<
      (
        pool: unknown,
        redis: unknown,
        nonce: string,
      ) => Promise<{ scope: unknown; redis_run_id: string }>
    >(),
  attempt: vi.fn<(pool: unknown, scope: unknown, work: () => Promise<void>) => Promise<unknown>>(),
  plan: vi.fn<() => Promise<unknown>>(),
}));

vi.mock('./controller.ts', () => ({
  resolveControllerModelNonce: host.resolve,
  withControllerModelAttempt: host.attempt,
}));
vi.mock('./redis.ts', () => ({
  requireModelRedis: () => Promise.resolve('a'.repeat(40)),
}));
vi.mock('./metering.ts', () => ({
  beginModelCall: () => Promise.resolve(() => Promise.resolve()),
}));
vi.mock('./provider.ts', () => ({
  forwardPlanProvider: host.plan,
  forwardProvider: vi.fn(),
}));

/** Mocked check, body read and upstream call order. */
const order: string[] = [];

const runId = 'a'.repeat(40);
const nonce = randomBytes(32).toString('base64url');

const scope = (plan: boolean) =>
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
    ...(plan ? { plan_auth: true } : {}),
  });

const pool = openDatabase('postgresql://malm:fixture@127.0.0.1:1/malm_plan_test');
const redis = new Redis({
  maxRetriesPerRequest: 0,
  enableOfflineQueue: false,
  commandTimeout: 1000,
  connectTimeout: 1000,
  lazyConnect: true,
});
const gateway = createModelGateway(
  pool,
  redis,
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
  undefined,
  pool,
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
  redis.disconnect();
  await pool.$client.end();
});

test('a normal API-key grant is refused on the plan route', async () => {
  host.resolve.mockResolvedValue({ scope: scope(false), redis_run_id: runId });
  const error = await refusal(
    gateway.forwardPlan(
      nonce,
      'Bearer fake-plan-bearer',
      { version: '2023-06-01' },
      Readable.from([Buffer.from('{}')]),
      new AbortController().signal,
    ),
  );
  expect(error.code).toStrictEqual('MODEL_SCOPE_INVALID');
  expect(host.attempt).not.toHaveBeenCalled();
});

test('the attempt check runs before the body is read and before any upstream call', async () => {
  order.length = 0;
  host.resolve.mockResolvedValue({ scope: scope(true), redis_run_id: runId });
  host.attempt.mockImplementation(async (_pool, _scope, work) => {
    order.push('check');
    return work();
  });
  host.plan.mockImplementation(() => {
    order.push('upstream');
    return Promise.resolve({
      status: 200,
      contentType: 'application/json',
      body: Readable.from([Buffer.from('{"id":"message"}')]),
    });
  });
  let sent = false;
  const source = new Readable({
    read() {
      if (sent) {
        this.push(null);
        return;
      }
      sent = true;
      order.push('body');
      this.push(
        Buffer.from(
          '{"model":"claude-sonnet-5-5","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}',
        ),
      );
    },
  });
  await gateway.forwardPlan(
    nonce,
    'Bearer fake-plan-bearer',
    { version: '2023-06-01' },
    source,
    new AbortController().signal,
  );
  expect(order).toStrictEqual(['check', 'body', 'upstream']);
  expect(host.attempt).toHaveBeenCalledTimes(1);
  expect(host.plan).toHaveBeenCalledTimes(1);
});

test('a plan grant is refused on the ordinary grant route', async () => {
  host.resolve.mockResolvedValue({ scope: scope(true), redis_run_id: runId });
  const error = await refusal(
    gateway.forward(
      nonce,
      Readable.from([Buffer.from('{}')]),
      new AbortController().signal,
      'messages',
    ),
  );
  expect(error.code).toStrictEqual('MODEL_SCOPE_INVALID');
  expect(host.attempt).not.toHaveBeenCalled();
});

test('a cancelled or finished execution refuses its plan grant before forwarding', async () => {
  const plan = scope(true);
  host.resolve.mockResolvedValue({ scope: plan, redis_run_id: runId });
  host.attempt.mockRejectedValueOnce(new ModelError('MODEL_SCOPE_INVALID'));
  const error = await refusal(
    gateway.forwardPlan(
      nonce,
      'Bearer fake-plan-bearer',
      { version: '2023-06-01' },
      Readable.from([Buffer.from('{"model":"claude-sonnet-5-5"}')]),
      new AbortController().signal,
    ),
  );
  expect(error.code).toStrictEqual('MODEL_SCOPE_INVALID');
  expect(host.attempt).toHaveBeenCalledTimes(1);
  expect(host.attempt.mock.calls[0]?.[1]).toStrictEqual(plan);
  expect(host.attempt.mock.calls[0]?.[2]).toBeInstanceOf(Function);
});
