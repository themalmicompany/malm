import { expect, test } from 'vitest';
import { planRouteRefusal } from './plan-route.ts';

test('the plan route is refused with a stable code while the local setting is off', () => {
  expect(
    planRouteRefusal(false, 'messages', { grant: 'grant', authorization: 'Bearer fake-bearer' }),
  ).toStrictEqual({
    status: 400,
    code: 'TRIAL_PLAN_UNSUPPORTED',
    message: 'Plan forwarding is disabled; start the local server with malm server up.',
  });
});

test('the plan route accepts messages and responses with a caller bearer', () => {
  expect(
    planRouteRefusal(true, 'messages', { grant: 'grant', authorization: 'Bearer fake-bearer' }),
  ).toBeUndefined();
  expect(
    planRouteRefusal(true, 'responses', {
      grant: 'grant',
      authorization: 'Bearer fake-bearer',
      accountId: 'account-1',
    }),
  ).toBeUndefined();
  expect(
    planRouteRefusal(true, 'chat-completions', {
      grant: 'grant',
      authorization: 'Bearer fake-bearer',
    }),
  ).toStrictEqual({
    status: 400,
    code: 'TRIAL_PLAN_UNSUPPORTED',
    message: 'Plan forwarding supports only the messages and responses operations.',
  });
  for (const operation of ['messages', 'responses']) {
    for (const authorization of [undefined, 'Bearer ']) {
      expect(
        planRouteRefusal(true, operation, {
          grant: 'grant',
          authorization: authorization,
          accountId: 'account-1',
        }),
      ).toStrictEqual({
        status: 401,
        code: 'MODEL_GRANT_INVALID',
        message: 'A plan bearer credential is required.',
      });
    }
  }
});

test('a ChatGPT plan call without its account header is refused', () => {
  expect(
    planRouteRefusal(true, 'responses', { grant: 'grant', authorization: 'Bearer fake-bearer' }),
  ).toStrictEqual({
    status: 401,
    code: 'MODEL_GRANT_INVALID',
    message: 'A ChatGPT plan call requires its ChatGPT account header.',
  });
});

test('a request without a plan grant stays on the ordinary grant route', () => {
  expect(
    planRouteRefusal(false, 'messages', { grant: undefined, authorization: 'Bearer grant' }),
  ).toBeUndefined();
});
