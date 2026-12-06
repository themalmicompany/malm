import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { selectSavedReviews } from '../grading/review/select-reviews.ts';
import { executeReviews } from './review-saved-trials.ts';
import { createJudgeFixture, writeReviewFixtureJson } from './review.fixture.ts';

const runtime = {
  image_id: 'controlled-backend',
  client_version: 'test',
  rewardkit_version: '0.2.3' as const,
};

const reviewFor = (expectationId: string, line: number) => ({
  expectation_id: expectationId,
  grade: 'passed',
  explanation: 'Controlled response, not a semantic accuracy test.',
  evidence: [{ source_id: 'task.json', pointer: null, line }],
  limitations: [],
});

const submitted = (line: number) => reviewFor('invoice-status', line);

const trial = 'scenario-0-coding-agent-0-repeat-1';

const withFixture = async (
  run: (fixture: Awaited<ReturnType<typeof createJudgeFixture>>) => Promise<void>,
) => {
  const home = await mkdtemp(join(tmpdir(), 'review-retry-'));
  vi.stubEnv('MALM_HOME', home);
  try {
    await run(await createJudgeFixture(home));
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
};

test('one rejected citation is retried once with the valid line range, then accepted', async () => {
  await withFixture(async (fixture) => {
    const selected = await selectSavedReviews(fixture.runId, {
      trials: [trial],
      codingAgent: 'claude',
      model: 'fixture-model',
    });
    let calls = 0;
    const result = await executeReviews(selected, {
      environment: { JUDGE_TEST_KEY: 'fixture-credential' },
      runtime,
      execute: () => {
        calls++;
        return Promise.resolve({
          status: 'completed' as const,
          output: JSON.stringify(submitted(calls === 1 ? 100000 : 1)),
          usage: { requests: 1 },
          logs: [],
          error: null,
        });
      },
    });
    expect({
      calls,
      status: result.status,
      attempts: result.attempts.map((attempt) => ({
        status: attempt.status,
        position: attempt.selection.position,
        previous: attempt.selection.previous_attempt_id !== null,
      })),
    }).toStrictEqual({
      calls: 2,
      status: 'completed',
      attempts: [
        { status: 'error', position: 0, previous: false },
        { status: 'completed', position: 0, previous: true },
      ],
    });
    const [first, second] = result.attempts;
    expect.assert(first && second);
    const taskLines = await readFile(
      join(
        fixture.directory,
        'judgments',
        second.trial_id,
        second.judgment_id,
        'evidence/task.json',
      ),
      'utf8',
    );
    const lines = taskLines.split(/\r?\n/u);
    if (lines.at(-1) === '') {
      lines.pop();
    }
    expect(second.selection).toStrictEqual({
      source: 'explicit',
      position: 0,
      previous_attempt_id: first.attempt_id,
      fallback_reason: `The cited line does not exist (task.json line 100000; that source has ${String(lines.length)} lines).`,
      retry: 'validation',
      reasoning_effort: null,
    });
    const prompt = await readFile(join(fixture.directory, second.path, '../prompt.md'), 'utf8');
    expect(prompt).toContain('Your previous answer was rejected');
    expect(prompt).toContain(`that source has ${String(lines.length)} lines`);
    expect(prompt).toContain('Cite only lines that exist.');
  });
});

test('a second rejected citation ends in error after exactly one retry', async () => {
  await withFixture(async (fixture) => {
    const selected = await selectSavedReviews(fixture.runId, {
      trials: [trial],
      codingAgent: 'claude',
      model: 'fixture-model',
    });
    let calls = 0;
    const result = await executeReviews(selected, {
      environment: { JUDGE_TEST_KEY: 'fixture-credential' },
      runtime,
      execute: () => {
        calls++;
        return Promise.resolve({
          status: 'completed' as const,
          output: JSON.stringify(submitted(100000)),
          usage: { requests: 1 },
          logs: [],
          error: null,
        });
      },
    });
    expect({
      calls,
      status: result.status,
      attempts: result.attempts.map((attempt) => ({
        status: attempt.status,
        position: attempt.selection.position,
      })),
    }).toStrictEqual({
      calls: 2,
      status: 'error',
      attempts: [
        { status: 'error', position: 0 },
        { status: 'error', position: 0 },
      ],
    });
  });
});

test('a reviewer runtime failure is not retried', async () => {
  await withFixture(async (fixture) => {
    const selected = await selectSavedReviews(fixture.runId, {
      trials: [trial],
      codingAgent: 'claude',
      model: 'fixture-model',
    });
    let calls = 0;
    const result = await executeReviews(selected, {
      environment: { JUDGE_TEST_KEY: 'fixture-credential' },
      runtime,
      execute: () => {
        calls++;
        return Promise.resolve({
          status: 'error' as const,
          output: '',
          usage: {},
          logs: [],
          error: 'Controlled model unavailable',
        });
      },
    });
    expect({
      calls,
      status: result.status,
      attempts: result.attempts.map((attempt) => attempt.status),
    }).toStrictEqual({ calls: 1, status: 'error', attempts: ['error'] });
  });
});

test('a shared session retries every rejected expectation with its own feedback', async () => {
  await withFixture(async (fixture) => {
    const scenario = fixture.run.config.scenarios[0];
    expect.assert(scenario);
    scenario.expectations?.push({
      id: 'invoice-format',
      text: 'The answer includes invoice IDs and amounts.',
    });
    await writeReviewFixtureJson(fixture.directory, 'execution.json', fixture.run);
    const selected = await selectSavedReviews(fixture.runId, {
      trials: [trial],
      codingAgent: 'claude',
      model: 'fixture-model',
    });
    const prompts: string[] = [];
    let calls = 0;
    const result = await executeReviews(selected, {
      environment: { JUDGE_TEST_KEY: 'fixture-credential' },
      runtime,
      execute: async ({ prompt, submissions }) => {
        calls++;
        prompts.push(prompt);
        expect.assert(submissions);
        expect(submissions.count).toStrictEqual(2);
        const retry = calls === 2;
        await submissions.onSubmission(
          0,
          JSON.stringify(
            retry ? reviewFor('invoice-status', 1) : reviewFor('invoice-status', 100000),
          ),
        );
        await submissions.onSubmission(
          1,
          JSON.stringify(
            retry ? reviewFor('invoice-format', 1) : reviewFor('invoice-format', 100000),
          ),
        );
        return {
          status: 'completed' as const,
          output: JSON.stringify({ submitted: 2 }),
          usage: { requests: 1 },
          logs: [],
          error: null,
        };
      },
    });
    expect({
      calls,
      status: result.status,
      attempts: result.attempts.map((attempt) => ({
        id: attempt.expectation_id,
        status: attempt.status,
        position: attempt.selection.position,
        retry: attempt.selection.retry ?? null,
      })),
    }).toStrictEqual({
      calls: 2,
      status: 'completed',
      attempts: [
        { id: 'invoice-status', status: 'error', position: 0, retry: null },
        { id: 'invoice-format', status: 'error', position: 0, retry: null },
        { id: 'invoice-status', status: 'completed', position: 0, retry: 'validation' },
        { id: 'invoice-format', status: 'completed', position: 0, retry: 'validation' },
      ],
    });
    expect.assert(prompts[1]);
    expect(prompts[1].match(/"previous_rejection":/gu)).toHaveLength(2);
    expect(prompts[1]).toContain('your earlier submission for that expectation was rejected');
  });
});

test('with a fallback reviewer, a rejection falls back without a retry; the last reviewer gets one retry', async () => {
  await withFixture(async (fixture) => {
    const selected = await selectSavedReviews(fixture.runId, { trials: [trial] });
    let calls = 0;
    const result = await executeReviews(selected, {
      environment: { JUDGE_TEST_KEY: 'fixture-credential' },
      runtime,
      execute: () => {
        calls++;
        // First reviewer rejected, last reviewer rejected once, then valid on its retry.
        const valid = calls === 3;
        return Promise.resolve({
          status: 'completed' as const,
          output: JSON.stringify(submitted(valid ? 1 : 100000)),
          usage: { requests: 1 },
          logs: [],
          error: null,
        });
      },
    });
    expect({
      calls,
      status: result.status,
      attempts: result.attempts.map((attempt) => ({
        model: attempt.reviewer.model,
        status: attempt.status,
        position: attempt.selection.position,
        retry: attempt.selection.retry ?? null,
      })),
    }).toStrictEqual({
      calls: 3,
      status: 'completed',
      attempts: [
        { model: 'claude-opus-5-5', status: 'error', position: 0, retry: null },
        { model: 'fixture-model', status: 'error', position: 1, retry: null },
        { model: 'fixture-model', status: 'completed', position: 1, retry: 'validation' },
      ],
    });
  });
});

test('an evidence integrity failure is not retried', async () => {
  await withFixture(async (fixture) => {
    const selected = await selectSavedReviews(fixture.runId, { trials: [trial] });
    let calls = 0;
    const result = await executeReviews(selected, {
      environment: { JUDGE_TEST_KEY: 'fixture-credential' },
      runtime,
      execute: async () => {
        calls++;
        // Tamper with the frozen snapshot after the reviewer started.
        const judgments = join(fixture.directory, 'judgments', trial);
        for (const id of await readdir(judgments)) {
          await writeFile(join(judgments, id, 'evidence/task.json'), '{"tampered":true}\n').catch(
            () => undefined,
          );
        }
        return {
          status: 'completed' as const,
          output: JSON.stringify(submitted(1)),
          usage: { requests: 1 },
          logs: [],
          error: null,
        };
      },
    });
    expect({
      calls,
      attempts: result.attempts.map((attempt) => ({
        status: attempt.status,
        code: 'error' in attempt ? attempt.error.code : null,
        retry: attempt.selection.retry ?? null,
      })),
    }).toStrictEqual({
      // The existing next-reviewer fallback still runs; neither attempt is a corrective retry.
      calls: 2,
      attempts: [
        { status: 'error', code: 'JUDGE_EVIDENCE_UNVERIFIED', retry: null },
        { status: 'error', code: 'JUDGE_EVIDENCE_UNVERIFIED', retry: null },
      ],
    });
  });
});
