import { expect, test } from 'vitest';
import { apiRecoveryHint } from './api-error.ts';

test.each(['TRIAL_PLAN_SECRET_INVALID', 'TRIAL_PLAN_SECRET_MISSING'])(
  '%s points at reconnecting the Claude plan',
  (code) => {
    expect(apiRecoveryHint(409, code)).toStrictEqual(
      'Reconnect the Claude plan with malm plan connect claude --container-token, then retry the attempt.',
    );
  },
);

test('TRIAL_PLAN_SECRET_READ_FAILED is a server-side read failure, not a reconnect', () => {
  expect(apiRecoveryHint(409, 'TRIAL_PLAN_SECRET_READ_FAILED')).toStrictEqual(
    'Retry the attempt. If it repeats, check that the local Malm server and its cluster are healthy.',
  );
});
