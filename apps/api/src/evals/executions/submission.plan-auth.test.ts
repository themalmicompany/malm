import { expect, test } from 'vitest';
import { ApiError } from '@malm/contracts';
import { executions } from '../database/tables/executions.ts';
import { assertPlanAuthSubmission } from './submission.ts';

const claude = [{ kind: 'claude' }];
const plan = { auth: { method: 'claude-plan' as const } };

const rejection = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) {
      return error.code;
    }
    throw error;
  }
  throw new Error('Expected a plan auth rejection.');
};

test('a plan submission is refused while the local setting is off', () => {
  expect(rejection(() => assertPlanAuthSubmission(plan, false, { agents: claude }))).toStrictEqual(
    'TRIAL_PLAN_UNSUPPORTED',
  );
});

test('a plan submission is accepted on a local server with one Claude agent', () => {
  expect(assertPlanAuthSubmission(plan, true, { agents: claude })).toStrictEqual(true);
  expect(assertPlanAuthSubmission({}, true, { agents: claude })).toStrictEqual(false);
});

test('the stored row carries only a plan flag, never a credential', () => {
  expect(executions.uses_plan_auth.columnType).toStrictEqual('PgBoolean');
  expect(executions.uses_plan_auth.notNull).toStrictEqual(true);
  expect(
    Object.keys(executions).filter((name) => /token|secret|credential/iu.test(name)),
  ).toStrictEqual([]);
});

test('plan auth is refused with another agent shape', () => {
  for (const agents of [[{ kind: 'codex' }], [{ kind: 'claude' }, { kind: 'claude' }]] as const) {
    expect(rejection(() => assertPlanAuthSubmission(plan, true, { agents: agents }))).toStrictEqual(
      'TRIAL_PLAN_UNSUPPORTED',
    );
  }
});
