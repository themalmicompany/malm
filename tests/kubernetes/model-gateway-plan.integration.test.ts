import { describe, expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { withControllerModelAttempt } from '../../apps/api/src/evals/model-gateway/controller.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';

import {
  admin,
  model,
  port,
  planPort,
  planForward,
  modelCalls,
  expectPlanRefusal,
  redisUrl,
  useModelGateway,
} from './model-gateway.fixture.ts';
import { seed, seedPlan } from './model-gateway.seed.fixture.ts';

describe.skipIf(!dbUrl || !redisUrl)(
  'real controller gateway, SQL, Redis and TLS: plan route',
  () => {
    useModelGateway();

    test('the plan route is refused while local plan Secrets are off', async () => {
      const { nonce } = await seedPlan();
      const result = await planForward(port, nonce);
      expectPlanRefusal(result, {
        status: 400,
        code: 'TRIAL_PLAN_UNSUPPORTED',
        message: 'Claude plan forwarding is disabled; start the local server with malm server up.',
        hint: 'Correct the request fields or upload size indicated by this error before submitting again.',
      });
      expect(result.body).not.toContain('fake-plan-bearer');
    });
    test('a cancelled execution refuses its plan grant on the plan route', async () => {
      const { execution, nonce } = await seedPlan();
      await admin.execute(
        sql`UPDATE malm.executions SET status='cancelled',cancel_requested_at=clock_timestamp() WHERE id=${execution}`,
      );
      const calls = await modelCalls(execution);
      const result = await planForward(planPort, nonce);
      expectPlanRefusal(result, {
        status: 403,
        code: 'MODEL_SCOPE_INVALID',
        message: 'Request could not be processed.',
        hint: 'Read the current assignment and obtain a grant for that authorized attempt. Do not reuse a stale grant.',
      });
      // The plan route never calls the fake provider, so the stored rows are the
      // evidence that the refusal happened before any forwarding: none may exist.
      expect(await modelCalls(execution)).toStrictEqual(calls);
      expect(calls).toStrictEqual(0);
    }, 60000);
    test('a finished execution refuses its plan grant on the plan route', async () => {
      const { execution, nonce } = await seedPlan();
      await admin.execute(sql`UPDATE malm.executions SET status='completed' WHERE id=${execution}`);
      const result = await planForward(planPort, nonce);
      expectPlanRefusal(result, {
        status: 403,
        code: 'MODEL_SCOPE_INVALID',
        message: 'Request could not be processed.',
        hint: 'Read the current assignment and obtain a grant for that authorized attempt. Do not reuse a stale grant.',
      });
      expect(await modelCalls(execution)).toStrictEqual(0);
    }, 60000);
    test('a live plan grant passes the same attempt check forwardPlan makes', async () => {
      const { route } = await seedPlan();
      await expect(
        withControllerModelAttempt(model, route, () => Promise.resolve(undefined)),
      ).resolves.toBeUndefined();
    }, 60000);
    test('a plan grant is refused on the ordinary grant route', async () => {
      const { nonce } = await seedPlan();
      const result = await planForward(port, undefined, 'Bearer ' + nonce);
      expectPlanRefusal(result, {
        status: 403,
        code: 'MODEL_SCOPE_INVALID',
        message: 'Request could not be processed.',
        hint: 'Read the current assignment and obtain a grant for that authorized attempt. Do not reuse a stale grant.',
      });
      expect(result.body).not.toContain('fake-plan-bearer');
    }, 60000);
    test('a normal grant is refused on the plan route', async () => {
      const { nonce } = await seed();
      const result = await planForward(planPort, nonce);
      expectPlanRefusal(result, {
        status: 403,
        code: 'MODEL_SCOPE_INVALID',
        message: 'Request could not be processed.',
        hint: 'Read the current assignment and obtain a grant for that authorized attempt. Do not reuse a stale grant.',
      });
      expect(result.body).not.toContain('fake-plan-bearer');
    }, 60000);
  },
);
