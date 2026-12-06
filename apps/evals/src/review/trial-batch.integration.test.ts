import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { parseJson } from '@malm/contracts';
import { reviewAttemptSchema } from '@malm/eval-contracts';
import { createJudgeFixture, writeReviewFixtureJson } from './review.fixture.ts';
import { selectSavedReviews } from '../grading/review/select-reviews.ts';
import { executeReviews } from './review-saved-trials.ts';

test.each(['timeout', 'cancel'] as const)(
  'one trial reviewer preserves early results after %s and never repeats accepted expectations',
  async (mode) => {
    const home = await mkdtemp(join(tmpdir(), 'review-siblings-'));
    vi.stubEnv('MALM_HOME', home);
    try {
      const fixture = await createJudgeFixture(home);
      const first = fixture.run.config.scenarios[0];
      expect.assert(first);
      first.expectations?.push({
        id: 'invoice-format',
        text: 'The answer includes invoice IDs and amounts.',
      });
      await writeReviewFixtureJson(fixture.directory, 'execution.json', fixture.run);
      const trial = 'scenario-0-coding-agent-0-repeat-1';
      const controller = new AbortController();
      let calls = 0;
      let admissions = 0;
      let releases = 0;
      const completed: string[] = [];
      const savedPaths: string[] = [];
      const published = new Map<string, string>();
      const submitted = (id: string) => ({
        expectation_id: id,
        grade: 'passed',
        explanation: 'Controlled boundary response.',
        evidence: [{ source_id: 'task.json', pointer: null, line: 1 }],
        limitations: [],
      });
      const result = await executeReviews(
        await selectSavedReviews(fixture.runId, { trials: [trial] }),
        {
          environment: { JUDGE_TEST_KEY: 'fixture-credential' },
          runtime: { image_id: 'controlled', client_version: 'test', rewardkit_version: '0.2.3' },
          signal: controller.signal,
          admit: () => {
            admissions++;
            return Promise.resolve({
              release: () => {
                releases++;
                return Promise.resolve();
              },
            });
          },
          onAttempt: async (attempt, path) => {
            savedPaths.push(path);
            published.set(path, await readFile(path, 'utf8'));
            if (attempt.status === 'completed') {
              completed.push(attempt.expectation_id);
            }
          },
          execute: async ({ prompt, submissions }) => {
            calls++;
            if (calls === 1) {
              expect.assert(submissions);
              expect(submissions.count).toStrictEqual(2);
              expect.assert(prompt.includes('invoice-status') && prompt.includes('invoice-format'));
              await submissions.onSubmission(0, JSON.stringify(submitted('invoice-status')));
              expect(completed).toStrictEqual(['invoice-status']);
              const path = savedPaths[0];
              expect.assert(path);
              expect(
                reviewAttemptSchema.parse(parseJson(await readFile(path, 'utf8'))).status,
              ).toStrictEqual('completed');
              if (mode === 'cancel') {
                controller.abort();
              }
              return {
                status: mode === 'cancel' ? 'cancelled' : 'timed_out',
                output: '',
                usage: { requests: 1 },
                logs: ['shared log'],
                error: 'Controlled later timeout',
              };
            }
            expect.assert(!prompt.includes('"expectation_id":"invoice-status"'));
            return {
              status: 'completed',
              output: JSON.stringify(submitted('invoice-format')),
              usage: { requests: 1 },
              logs: [],
              error: null,
            };
          },
        },
      );
      expect({
        calls,
        admissions,
        releases,
        completed,
        status: result.status,
        concurrency: result.concurrency,
      }).toStrictEqual({
        calls: mode === 'cancel' ? 1 : 2,
        admissions: mode === 'cancel' ? 1 : 2,
        releases: mode === 'cancel' ? 1 : 2,
        completed: mode === 'cancel' ? ['invoice-status'] : ['invoice-status', 'invoice-format'],
        status: mode === 'cancel' ? 'cancelled' : 'completed',
        concurrency: { configured: 2, effective: 1 },
      });
      expect(
        result.attempts.map((attempt) => ({
          id: attempt.expectation_id,
          status: attempt.status,
          position: attempt.selection.position,
        })),
      ).toStrictEqual([
        { id: 'invoice-status', status: 'completed', position: 0 },
        {
          id: 'invoice-format',
          status: mode === 'cancel' ? 'cancelled' : 'timed_out',
          position: 0,
        },
        ...(mode === 'cancel' ? [] : [{ id: 'invoice-format', status: 'completed', position: 1 }]),
      ]);
      expect((await readdir(join(fixture.directory, 'judgments', trial))).length).toStrictEqual(1);
      for (const attempt of result.attempts) {
        const { path, ...expected } = attempt;
        const absolute = join(fixture.directory, path);
        const body = await readFile(absolute, 'utf8');
        expect(body).toStrictEqual(published.get(absolute));
        expect(reviewAttemptSchema.parse(parseJson(body))).toStrictEqual(expected);
      }
      const primary = result.attempts[0];
      expect.assert(primary);
      expect(primary.usage).toStrictEqual({ session_usage: 'session-usage.json' });
      expect(
        parseJson(
          await readFile(join(fixture.directory, primary.path, '../session-usage.json'), 'utf8'),
        ),
      ).toStrictEqual({ requests: 1 });
      expect(result.attempts[1]?.usage).toStrictEqual({
        shared_attempt_id: primary.attempt_id,
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  },
);
