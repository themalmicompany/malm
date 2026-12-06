import { v4 as randomUUID } from 'uuid';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { runRecordSchema } from '@malm/eval-contracts';
import { createJudgeFixture } from './review.fixture.ts';
import { readTrialRecords, saveTrialRecord } from '../storage/trial-storage.ts';
import { createAutomaticJudgeCoordinator } from './automatic/coordinate-run.ts';

test.each(['task', 'orphaned-admission'] as const)(
  '%s credential failure stops queued work before lease release',
  async (phase) => {
    const home = await mkdtemp(join(tmpdir(), 'judge-credential-safety-'));
    vi.stubEnv('MALM_HOME', home);
    let coordinator: ReturnType<typeof createAutomaticJudgeCoordinator> | undefined;
    try {
      const fixture = await createJudgeFixture(home);
      const trial = (await readTrialRecords(fixture.directory))[0];
      expect.assert(trial?.harbor_directory);
      trial.status = 'running';
      trial.harbor_trial_id = randomUUID();
      await saveTrialRecord(fixture.directory, trial);
      coordinator = createAutomaticJudgeCoordinator({
        run: {
          directory: fixture.directory,
          record: runRecordSchema.parse({ ...fixture.run, status: 'running' }),
        },
        concurrency: 1,
        environment: { JUDGE_TEST_KEY: 'fixture-only' },
        capture: () => Promise.resolve(),
      });
      await coordinator.handleRequest(
        { event: 'model_admit', harbor_trial_id: trial.harbor_trial_id, phase: 'task' },
        randomUUID(),
      );
      if (phase === 'orphaned-admission') {
        await coordinator.handleRequest(
          {
            event: 'task_evidence_ready',
            harbor_trial_id: trial.harbor_trial_id,
            timestamp: new Date().toISOString(),
            outcome: 'completed',
            step_result: { step_name: 'task' },
          },
          randomUUID(),
        );
      }
      let queuedStarted = false;
      const waiting = coordinator
        .handleRequest(
          { event: 'model_admit', harbor_trial_id: trial.harbor_trial_id, phase: 'debrief' },
          randomUUID(),
        )
        .then(() => {
          queuedStarted = true;
        });
      // eslint-disable-next-line vitest/valid-expect -- awaited below, after the recovery phase triggers the rejection
      const rejected = expect(waiting).rejects.toThrow(/recovery|cancelled|unreleased/u);
      if (phase === 'orphaned-admission') {
        await coordinator.settle();
      } else {
        coordinator.stop(new Error('Controlled task stop recovery is required.'));
      }
      await rejected;
      await coordinator.settle();
      expect({
        queuedStarted,
        aborted: coordinator.signal.aborted,
        failed: Boolean(coordinator.failure),
      }).toStrictEqual({ queuedStarted: false, aborted: true, failed: true });
    } finally {
      await coordinator?.settle();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  },
);
