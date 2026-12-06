import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { selectSavedReviews } from '../grading/review/select-reviews.ts';
import { executeReviews } from './review-saved-trials.ts';
import { createJudgeFixture } from './review.fixture.ts';

test('credential recovery failure stops queued reviews before they reuse the login', async () => {
  const home = await mkdtemp(join(tmpdir(), 'review-recovery-pool-'));
  vi.stubEnv('MALM_HOME', home);
  try {
    const fixture = await createJudgeFixture(home);
    const selected = await selectSavedReviews(fixture.runId, {
      config: { ...fixture.config, settings: { ...fixture.config.settings, concurrency: 1 } },
    });
    let calls = 0;
    const result = await executeReviews(selected, {
      runtime: { image_id: 'sha256:test', client_version: 'test', rewardkit_version: '0.2.3' },
      environment: { JUDGE_TEST_KEY: 'private-key' },
      execute: () => {
        calls++;
        return Promise.resolve({
          status: 'error',
          output: '',
          usage: {},
          logs: [],
          error: 'Credential export failed',
          retryable: false,
        });
      },
    });
    expect({
      calls,
      status: result.status,
      attempts: result.attempts.length,
      outcomes: result.outcomes.length,
    }).toStrictEqual({ calls: 1, status: 'error', attempts: 6, outcomes: 6 });
    expect(
      result.attempts.map((attempt) => ('error' in attempt ? attempt.error.code : attempt.status)),
    ).toStrictEqual(Array.from({ length: 6 }, () => 'JUDGE_RECOVERY_REQUIRED'));
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
