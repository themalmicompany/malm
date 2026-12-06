import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { evalConfigSchema } from '@malm/eval-contracts';
import { selectSavedReviews } from '../grading/review/select-reviews.ts';
import { executeReviews } from './review-saved-trials.ts';
import { createJudgeFixture, emptyReviewResponse } from './review.fixture.ts';

const runtime = {
  image_id: 'sha256:test',
  client_version: 'test',
  rewardkit_version: '0.2.3' as const,
};
const verdict = (grade: 'passed' | 'failed' | 'ungradable') => ({
  status: 'completed' as const,
  output: JSON.stringify({
    expectation_id: 'invoice-status',
    grade,
    explanation: 'Controlled routing result.',
    evidence: [{ source_id: 'task.json', pointer: null, line: 1 }],
    limitations: grade === 'ungradable' ? ['Evidence is insufficient.'] : [],
  }),
  usage: { output_tokens: 12 },
  logs: [],
  error: null,
});
const trial = 'scenario-0-coding-agent-0-repeat-1';

test('automatic technical fallback preserves all attempts and one frozen input without changing the task matrix', async () => {
  const home = await mkdtemp(join(tmpdir(), 'review-routing-'));
  vi.stubEnv('MALM_HOME', home);
  try {
    const fixture = await createJudgeFixture(home);
    const before = await readFile(join(fixture.directory, 'execution.json'), 'utf8');
    const config = evalConfigSchema.parse({
      ...fixture.config,
      env: {
        ...fixture.config.env,
        CODEX_KEY: { kind: 'env', from_env: 'CODEX_KEY' },
        CLAUDE_KEY: { kind: 'env', from_env: 'CLAUDE_KEY' },
        DEEPSEEK_KEY: { kind: 'env', from_env: 'DEEPSEEK_KEY' },
      },
      agents: [
        {
          kind: 'codex',
          model: 'gpt-6-luna',
          auth: { kind: 'api-key', key_env: 'CODEX_KEY' },
        },
        {
          kind: 'claude',
          model: 'haiku',
          auth: { kind: 'api-key', key_env: 'CLAUDE_KEY' },
        },
        {
          kind: 'opencode',
          model: 'deepseek/deepseek-v4-flash',
          auth: { kind: 'api-key', key_env: 'DEEPSEEK_KEY' },
        },
      ],
    });
    const selected = await selectSavedReviews(fixture.runId, { config, trials: [trial] });
    expect(
      selected.reviews[0]?.reviewers.map((choice) => ({
        client: choice.reviewer.kind,
        model: choice.reviewer.model,
        source: choice.source,
        effort: choice.reasoning_effort,
      })),
    ).toStrictEqual([
      { client: 'codex', model: 'gpt-6.1-sol', source: 'default', effort: 'high' },
      { client: 'claude', model: 'claude-opus-5-5', source: 'default', effort: null },
      { client: 'opencode', model: 'deepseek/deepseek-v4-pro', source: 'default', effort: null },
      { client: 'claude', model: 'fixture-model', source: 'task-model', effort: null },
    ]);
    const calls: string[] = [];
    const result = await executeReviews(selected, {
      runtime,
      environment: {
        CLAUDE_KEY: 'private-claude-value',
        DEEPSEEK_KEY: 'private-deepseek-value',
        JUDGE_TEST_KEY: 'private-fixture-value',
      },
      execute: (input) =>
        Promise.resolve().then(() => {
          calls.push(input.reviewer.model);
          if (input.reviewer.model === 'claude-opus-5-5') {
            return { ...emptyReviewResponse, output: '{}', usage: { input_tokens: 9 } };
          }
          if (input.reviewer.kind === 'opencode') {
            return {
              status: 'timed_out',
              output: '',
              usage: { output_tokens: 4 },
              logs: ['private-deepseek-value'],
              error: 'Provider timeout',
            };
          }
          return verdict('passed');
        }),
    });
    expect(calls).toStrictEqual(['claude-opus-5-5', 'deepseek/deepseek-v4-pro', 'fixture-model']);
    expect(
      result.attempts.map((attempt) => ({
        status: attempt.status,
        position: attempt.selection.position,
        previous: attempt.selection.previous_attempt_id,
        runtime: attempt.runtime,
        usage: attempt.usage,
      })),
    ).toStrictEqual([
      { status: 'error', position: 0, previous: null, runtime: null, usage: {} },
      {
        status: 'error',
        position: 1,
        previous: result.attempts[0]?.attempt_id,
        runtime,
        usage: { input_tokens: 9 },
      },
      {
        status: 'timed_out',
        position: 2,
        previous: result.attempts[1]?.attempt_id,
        runtime,
        usage: { output_tokens: 4 },
      },
      {
        status: 'completed',
        position: 3,
        previous: result.attempts[2]?.attempt_id,
        runtime,
        usage: { output_tokens: 12 },
      },
    ]);
    expect(result.status).toStrictEqual('completed');
    const unavailable = result.attempts[0];
    expect.assert(unavailable);
    expect(
      await readFile(
        join(fixture.directory, unavailable.path, '..', unavailable.raw_output),
        'utf8',
      ),
    ).toStrictEqual('');
    expect(result.outcomes).toStrictEqual([
      {
        trial_id: trial,
        expectation_id: 'invoice-status',
        attempt_id: result.attempts[3]?.attempt_id,
        status: 'completed',
      },
    ]);
    expect(new Set(result.attempts.map((attempt) => attempt.evidence_sha256)).size).toStrictEqual(
      1,
    );
    expect(new Set(result.attempts.map((attempt) => attempt.judgment_id)).size).toStrictEqual(1);
    expect(result.concurrency.effective).toStrictEqual(1);
    expect(await readFile(join(fixture.directory, 'execution.json'), 'utf8')).toStrictEqual(before);
    expect.assert(!JSON.stringify(result).includes('private-'));
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

test('accepted failed and ungradable verdicts never trigger fallback', async () => {
  const home = await mkdtemp(join(tmpdir(), 'review-verdict-routing-'));
  vi.stubEnv('MALM_HOME', home);
  try {
    const fixture = await createJudgeFixture(home);
    const selected = await selectSavedReviews(fixture.runId, { trials: [trial] });
    for (const grade of ['failed', 'ungradable'] as const) {
      const calls: string[] = [];
      const result = await executeReviews(selected, {
        runtime,
        environment: { JUDGE_TEST_KEY: 'private-key' },
        execute: (input) =>
          Promise.resolve().then(() => {
            calls.push(input.reviewer.model);
            return verdict(grade);
          }),
      });
      expect(calls).toStrictEqual(['claude-opus-5-5']);
      expect(result.attempts.length).toStrictEqual(1);
      expect(result.status).toStrictEqual('completed');
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

test('pinned overrides and cancellation stop the chain', async () => {
  const home = await mkdtemp(join(tmpdir(), 'review-stop-routing-'));
  vi.stubEnv('MALM_HOME', home);
  try {
    const fixture = await createJudgeFixture(home);
    for (const mode of ['explicit', 'cancelled'] as const) {
      const controller = new AbortController();
      const selected = await selectSavedReviews(fixture.runId, {
        trials: [trial],
        ...(mode === 'explicit' ? { codingAgent: 'claude', model: 'custom-review-model' } : {}),
      });
      let calls = 0;
      const result = await executeReviews(selected, {
        runtime,
        signal: controller.signal,
        environment: { JUDGE_TEST_KEY: 'private-key' },
        execute: () =>
          Promise.resolve().then(() => {
            calls++;
            if (mode === 'cancelled') {
              controller.abort();
            }
            return {
              status: 'error',
              output: '',
              usage: {},
              logs: [],
              error: 'Controlled technical error',
            };
          }),
      });
      expect(calls).toStrictEqual(1);
      expect(result.attempts.length).toStrictEqual(1);
      expect(result.status).toStrictEqual(mode === 'cancelled' ? 'cancelled' : 'error');
      if (mode === 'explicit') {
        expect(result.attempts[0]?.reviewer.model).toStrictEqual('custom-review-model');
      }
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
