import { expect, test } from 'vitest';
import type { EvalAgent } from '@malm/eval-contracts';
import { selectReviewers } from '../grading/review/reviewer-policy.ts';

const task: EvalAgent = {
  kind: 'claude',
  model: 'fixture-model',
  auth: { kind: 'api-key', key_env: 'JUDGE_TEST_KEY' },
};

test('OpenCode credential bindings select strong native reviewers without mutating task models', () => {
  const configured: EvalAgent[] = [
    {
      kind: 'opencode',
      model: 'openai/gpt-6-luna',
      auth: { kind: 'api-key', key_env: 'OPENAI_TASK_KEY' },
    },
    {
      kind: 'opencode',
      model: 'anthropic/claude-haiku-4-5-20251001',
      auth: { kind: 'api-key', key_env: 'ANTHROPIC_TASK_KEY' },
    },
  ];
  const before = structuredClone(configured);
  const selected = selectReviewers(configured, task, {});
  expect(selected).toStrictEqual([
    {
      reviewer: {
        kind: 'codex',
        model: 'gpt-6.1-sol',
        auth: { kind: 'api-key', key_env: 'OPENAI_TASK_KEY' },
      },
      source: 'default',
      reasoning_effort: 'high',
    },
    {
      reviewer: {
        kind: 'claude',
        model: 'claude-opus-5-5',
        auth: { kind: 'api-key', key_env: 'ANTHROPIC_TASK_KEY' },
      },
      source: 'default',
      reasoning_effort: null,
    },
    { reviewer: task, source: 'task-model', reasoning_effort: null },
  ]);
  expect(
    selectReviewers(configured, task, { codingAgent: 'codex', model: 'gpt-6.1-sol' }),
  ).toStrictEqual([{ ...selected[0], source: 'explicit' }]);
  expect(configured).toStrictEqual(before);
  expect(selectReviewers([...configured, task], task, {})[1]?.reviewer).toStrictEqual({
    ...task,
    model: 'claude-opus-5-5',
  });
});

test('an exact model selects its own auth binding and ambiguous overrides are rejected', () => {
  const configured: EvalAgent[] = [
    { kind: 'codex', model: 'gpt-6-luna', auth: { kind: 'api-key', key_env: 'FIRST' } },
    {
      kind: 'codex',
      model: 'gpt-6.1-sol',
      auth: { kind: 'api-key', key_env: 'SECOND' },
    },
  ];
  expect(
    selectReviewers(configured, task, { codingAgent: 'codex', model: 'gpt-6.1-sol' }),
  ).toStrictEqual([{ reviewer: configured[1], source: 'explicit', reasoning_effort: 'high' }]);
  expect(() =>
    selectReviewers(configured, task, { codingAgent: 'codex', model: 'another-model' }),
  ).toThrow(/Multiple authentication bindings/u);
});
