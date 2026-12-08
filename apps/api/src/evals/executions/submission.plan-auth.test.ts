import { expect, test } from 'vitest';
import { ApiError } from '@malm/contracts';
import type { EvalAgent } from '@malm/eval-contracts';
import { executions } from '../database/tables/executions.ts';
import { assertPlanAuthSubmission } from './submission.ts';

const agent = {
  kind: 'claude' as const,
  model: 'claude-sonnet-5-5',
  auth: { kind: 'api-key' as const, key_env: 'ANTHROPIC_API_KEY' },
};
const claude = [agent];
const scenarios = [{}];
const mixed = (agents: EvalAgent[]) => ({
  agents,
  scenarios,
  settings: { repetitions: 1, concurrency: 30 },
});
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

const served = ['claude-sonnet-5-5'];

test('a plan submission is refused while the local setting is off', () => {
  expect(
    rejection(() =>
      assertPlanAuthSubmission({
        body: plan,
        localPlanSecrets: false,
        config: { agents: claude, scenarios },
        reviewModels: served,
      }),
    ),
  ).toStrictEqual('TRIAL_PLAN_UNSUPPORTED');
});

test('a plan submission is accepted on a local server with a Claude agent', () => {
  expect(
    assertPlanAuthSubmission({
      body: plan,
      localPlanSecrets: true,
      config: { agents: claude, scenarios },
      reviewModels: [],
    }),
  ).toStrictEqual(true);
  expect(
    assertPlanAuthSubmission({
      body: {},
      localPlanSecrets: true,
      config: { agents: claude, scenarios },
      reviewModels: [],
    }),
  ).toStrictEqual(false);
});

test('the stored row carries only a plan flag, never a credential', () => {
  expect(executions.uses_plan_auth.columnType).toStrictEqual('PgBoolean');
  expect(executions.uses_plan_auth.notNull).toStrictEqual(true);
  expect(
    Object.keys(executions).filter((name) => /token|secret|credential/iu.test(name)),
  ).toStrictEqual([]);
});

test('plan auth needs a Claude agent but allows others beside it, repeated or not', () => {
  const codex = { ...agent, kind: 'codex' as const };
  const opencode = { ...agent, kind: 'opencode' as const };
  for (const agents of [
    [agent, codex, opencode],
    [agent, agent],
    [codex, agent],
  ]) {
    // Concurrency 30 per agent: no cap may depend on a plan run.
    expect(
      assertPlanAuthSubmission({
        body: plan,
        localPlanSecrets: true,
        config: mixed(agents),
        reviewModels: served,
      }),
    ).toStrictEqual(true);
  }
  for (const agents of [[codex], [codex, opencode]]) {
    expect(
      rejection(() =>
        assertPlanAuthSubmission({
          body: plan,
          localPlanSecrets: true,
          config: { agents, scenarios },
          reviewModels: served,
        }),
      ),
    ).toStrictEqual('TRIAL_PLAN_UNSUPPORTED');
  }
});

test('reviewed expectations on plan auth run on any served review model', () => {
  const reviewed = [{ expectations: [{ id: 'a', text: 'b' }] }];
  const config = { agents: claude, scenarios: reviewed };
  expect(
    rejection(() =>
      assertPlanAuthSubmission({
        body: plan,
        localPlanSecrets: true,
        config: config,
        reviewModels: [],
      }),
    ),
  ).toStrictEqual('TRIAL_PLAN_REVIEW_UNSUPPORTED');
  for (const models of [['gpt-5.5'], ['deepseek-flash'], served, undefined]) {
    expect(
      assertPlanAuthSubmission({
        body: plan,
        localPlanSecrets: true,
        config: config,
        reviewModels: models,
      }),
    ).toStrictEqual(true);
  }
  expect(
    assertPlanAuthSubmission({
      body: {},
      localPlanSecrets: true,
      config: config,
      reviewModels: [],
    }),
  ).toStrictEqual(false);
});

test('the refusal names the keys that add a review model', () => {
  const config = { agents: claude, scenarios: [{ expectations: [{ id: 'a', text: 'b' }] }] };
  expect(() =>
    assertPlanAuthSubmission({
      body: plan,
      localPlanSecrets: true,
      config: config,
      reviewModels: [],
    }),
  ).toThrow('malm server up with ANTHROPIC_API_KEY, OPENAI_API_KEY or DEEPSEEK_API_KEY set');
});

test('the stored row carries the reviewer resolved at submission', () => {
  expect(executions.review_agents.columnType).toStrictEqual('PgCustomColumn');
  expect(executions.review_agents.notNull).toStrictEqual(true);
});
