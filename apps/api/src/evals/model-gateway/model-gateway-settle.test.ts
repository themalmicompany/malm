import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Redis } from 'ioredis';
import { afterAll, expect, test, vi } from 'vitest';
import { openDatabase } from '../../database/connection.ts';
import { createModelGateway } from './gateway.ts';
import { ModelError } from './limits.ts';
import { controllerModelScopeSchema } from './gateway.schema.ts';

const redisSlot = 'a'.repeat(40);
const orgId = randomUUID();

const host = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<{ scope: unknown; redis_run_id: string }>>(),
  settle: vi.fn<(...args: unknown[]) => Promise<void>>(),
  forward: vi.fn<() => Promise<unknown>>(),
}));

vi.mock('./controller.ts', () => ({
  resolveControllerModelNonce: host.resolve,
  withControllerModelAttempt: vi.fn(),
}));
vi.mock('./redis.ts', () => ({
  requireModelRedis: () => Promise.resolve('a'.repeat(40)),
}));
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
  settleControllerModelCall: host.settle,
}));
vi.mock('./provider.ts', () => ({
  forwardPlanProvider: vi.fn(),
  forwardProvider: host.forward,
}));

const pool = openDatabase('postgresql://malm:fixture@127.0.0.1:1/malm_settle_test');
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

afterAll(async () => {
  redis.disconnect();
  await pool.$client.end();
});

test('a definitive refusal falls back to an uncertain settle when the true settle fails', async () => {
  host.resolve.mockResolvedValue({
    redis_run_id: redisSlot,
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
      provider: 'anthropic',
      operation: 'messages',
      model: 'claude-sonnet-5-5',
    }),
  });
  host.settle
    .mockRejectedValueOnce(new Error('redis unavailable'))
    .mockResolvedValueOnce(undefined);
  host.forward.mockRejectedValue(
    new ModelError('MODEL_PROVIDER_CREDIT_EXHAUSTED', {
      provider: { status: 400, message: 'credit balance is too low' },
    }),
  );
  const source = Readable.from([
    Buffer.from(
      '{"model":"claude-sonnet-5-5","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}',
    ),
  ]);
  await expect(gateway.forward('nonce', source, undefined, 'messages')).rejects.toMatchObject({
    code: 'MODEL_PROVIDER_CREDIT_EXHAUSTED',
  });
  expect(host.settle.mock.calls.map((call) => call[4])).toStrictEqual([true, false]);
});
