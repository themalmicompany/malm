import { expect, test } from 'vitest';
import { planRouteRefusal } from './server.ts';

test('the plan route is refused with a stable code while the local setting is off', () => {
  expect(planRouteRefusal(false, 'messages', 'grant', 'Bearer fake-bearer')).toStrictEqual({
    status: 400,
    code: 'TRIAL_PLAN_UNSUPPORTED',
    message: 'Claude plan forwarding is disabled; start the local server with malm server up.',
  });
});

test('the plan route accepts only the messages operation with a caller bearer', () => {
  expect(planRouteRefusal(true, 'messages', 'grant', 'Bearer fake-bearer')).toBeUndefined();
  expect(planRouteRefusal(true, 'chat-completions', 'grant', 'Bearer fake-bearer')).toStrictEqual({
    status: 400,
    code: 'TRIAL_PLAN_UNSUPPORTED',
    message: 'Claude plan forwarding supports only the messages operation.',
  });
  expect(planRouteRefusal(true, 'messages', 'grant', undefined)).toStrictEqual({
    status: 401,
    code: 'MODEL_GRANT_INVALID',
    message: 'A Claude plan bearer credential is required.',
  });
  expect(planRouteRefusal(true, 'messages', 'grant', 'Bearer ')).toStrictEqual({
    status: 401,
    code: 'MODEL_GRANT_INVALID',
    message: 'A Claude plan bearer credential is required.',
  });
});

test('a request without a plan grant stays on the ordinary grant route', () => {
  expect(planRouteRefusal(false, 'messages', undefined, 'Bearer grant')).toBeUndefined();
});
