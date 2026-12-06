import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { parseJson } from '@malm/contracts';
import { reviewAttemptSchema } from '@malm/eval-contracts';
import * as storage from '../storage/review/review-storage.ts';
import { createJudgeFixture } from './review.fixture.ts';
import { selectSavedReviews } from '../grading/review/select-reviews.ts';
import { executeReviews } from './review-saved-trials.ts';

test('cancellation after the first queued publication terminalizes prepared reviews without starting a reviewer', async () => {
  const home = await mkdtemp(join(tmpdir(), 'review-prepare-cancel-'));
  vi.stubEnv('MALM_HOME', home);
  const controller = new AbortController();
  const publish = storage.saveReviewAttempt;
  const intercept = vi
    .spyOn(storage, 'saveReviewAttempt')
    .mockImplementation(async (directory, attempt) => {
      const path = await publish(directory, attempt);
      if (attempt.status === 'queued') {
        controller.abort();
      }
      return path;
    });
  try {
    const fixture = await createJudgeFixture(home);
    let calls = 0;
    const result = await executeReviews(
      await selectSavedReviews(fixture.runId, { codingAgent: 'claude', model: 'fixture-model' }),
      {
        environment: { JUDGE_TEST_KEY: 'fixture-credential' },
        runtime: { image_id: 'controlled', client_version: 'test', rewardkit_version: '0.2.3' },
        signal: controller.signal,
        execute: () => {
          calls++;
          return Promise.reject(new Error('Cancelled preparation must not launch a reviewer.'));
        },
      },
    );
    expect({
      calls,
      status: result.status,
      states: result.attempts.map((attempt) => attempt.status),
      locked: (await readdir(fixture.directory)).includes('execution.lock'),
    }).toStrictEqual({
      calls: 0,
      status: 'cancelled',
      states: Array.from({ length: 6 }, () => 'cancelled'),
      locked: false,
    });
    for (const attempt of result.attempts) {
      const { path, ...expected } = attempt;
      expect(
        reviewAttemptSchema.parse(parseJson(await readFile(join(fixture.directory, path), 'utf8'))),
      ).toStrictEqual(expected);
    }
  } finally {
    intercept.mockRestore();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
