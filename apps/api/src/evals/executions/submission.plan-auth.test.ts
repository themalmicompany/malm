import { expect, test } from 'vitest';
import { ApiError } from '@malm/contracts';
import type { EvalAgent } from '@malm/eval-contracts';
import { executions } from '../database/tables/executions.ts';
import { assertPlanAuthSubmission, submissionReviews } from './submission.ts';

const agent = {
  kind: 'claude' as const,
  model: 'claude-sonnet-5-5',
  auth: { kind: 'api-key' as const, key_env: 'ANTHROPIC_API_KEY' },
};
const claude = [agent];
const mixed = (agents: EvalAgent[]) => ({
  agents,
  settings: { repetitions: 1, concurrency: 30 },
});
const plan = { auth: { plans: ['claude-plan' as const] } };
const chatgpt = { auth: { plans: ['chatgpt-plan' as const] } };
const both = { auth: { plans: ['claude-plan' as const, 'chatgpt-plan' as const] } };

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
  expect(
    rejection(() =>
      assertPlanAuthSubmission({
        body: plan,
        localPlanSecrets: false,
        config: { agents: claude },
      }),
    ),
  ).toStrictEqual('TRIAL_PLAN_UNSUPPORTED');
});

test('a plan submission is accepted on a local server with a Claude agent', () => {
  expect(
    assertPlanAuthSubmission({
      body: plan,
      localPlanSecrets: true,
      config: { agents: claude },
    }),
  ).toStrictEqual({ claude: true, chatgpt: false });
  expect(
    assertPlanAuthSubmission({
      body: {},
      localPlanSecrets: true,
      config: { agents: claude },
    }),
  ).toStrictEqual({ claude: false, chatgpt: false });
});

test('each plan applies to its own agents: a ChatGPT plan needs a Codex agent', () => {
  const codex = {
    kind: 'codex' as const,
    model: 'gpt-5.6-luna',
    auth: { kind: 'api-key' as const, key_env: 'OPENAI_API_KEY' },
  };
  expect(
    assertPlanAuthSubmission({
      body: chatgpt,
      localPlanSecrets: true,
      config: { agents: [codex] },
    }),
  ).toStrictEqual({ claude: false, chatgpt: true });
  expect(
    assertPlanAuthSubmission({
      body: both,
      localPlanSecrets: true,
      config: mixed([agent, codex]),
    }),
  ).toStrictEqual({ claude: true, chatgpt: true });
  for (const body of [chatgpt, both]) {
    expect(
      rejection(() =>
        assertPlanAuthSubmission({ body, localPlanSecrets: true, config: { agents: claude } }),
      ),
    ).toStrictEqual('TRIAL_PLAN_UNSUPPORTED');
  }
  expect(
    rejection(() =>
      assertPlanAuthSubmission({
        body: chatgpt,
        localPlanSecrets: false,
        config: { agents: [codex] },
      }),
    ),
  ).toStrictEqual('TRIAL_PLAN_UNSUPPORTED');
});

test('the stored row carries only plan flags, never a credential', () => {
  for (const column of [
    executions.uses_plan_auth,
    executions.uses_chatgpt_plan,
    executions.uses_plan_reviews,
  ]) {
    expect(column.columnType).toStrictEqual('PgBoolean');
    expect(column.notNull).toStrictEqual(true);
  }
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
      }),
    ).toStrictEqual({ claude: true, chatgpt: false });
  }
  for (const agents of [[codex], [codex, opencode]]) {
    expect(
      rejection(() =>
        assertPlanAuthSubmission({
          body: plan,
          localPlanSecrets: true,
          config: { agents },
        }),
      ),
    ).toStrictEqual('TRIAL_PLAN_UNSUPPORTED');
  }
});

test('the stored row carries the reviewer resolved at submission', () => {
  expect(executions.review_agents.columnType).toStrictEqual('PgCustomColumn');
  expect(executions.review_agents.notNull).toStrictEqual(true);
});

test('an Anthropic key keeps the reviews; only a Claude plan without one reviews on the plan', () => {
  const opus = { ...agent, model: 'claude-opus-5-5' };
  const codex = {
    kind: 'codex' as const,
    model: 'gpt-5.5',
    auth: { kind: 'api-key' as const, key_env: 'OPENAI_API_KEY' },
  };
  expect(submissionReviews(true, [agent, codex], ['claude-opus-5-5'])).toStrictEqual({
    reviews: false,
    reviewAgents: [opus, opus],
  });
  expect(submissionReviews(true, [agent, codex], ['gpt-5.5'])).toStrictEqual({
    reviews: true,
    reviewAgents: [agent, agent],
  });
  expect(submissionReviews(true, [agent], [])).toStrictEqual({
    reviews: true,
    reviewAgents: [agent],
  });
  expect(submissionReviews(false, [agent, codex], ['gpt-5.5'])).toStrictEqual({
    reviews: false,
    reviewAgents: [{ ...codex, model: 'gpt-5.5' }, codex],
  });
});
