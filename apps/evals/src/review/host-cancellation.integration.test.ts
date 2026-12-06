import { v4 as randomUUID } from 'uuid';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createJudgeFixture } from './review.fixture.ts';
import { createAutomaticJudgeCoordinator } from './automatic/coordinate-run.ts';
import { readTrialRecords, saveTrialRecord } from '../storage/trial-storage.ts';

test('immediate and repeated admission cancellation does not abort healthy siblings', async () => {
  const home = await mkdtemp(join(tmpdir(), 'admission-cancel-race-'));
  let coordinator: ReturnType<typeof createAutomaticJudgeCoordinator> | undefined;
  try {
    const fixture = await createJudgeFixture(home);
    const trial = (await readTrialRecords(fixture.directory))[0];
    expect.assert(trial);
    trial.status = 'running';
    trial.harbor_trial_id = randomUUID();
    await saveTrialRecord(fixture.directory, trial);
    coordinator = createAutomaticJudgeCoordinator({
      run: { directory: fixture.directory, record: { ...fixture.run, status: 'running' } },
      concurrency: 1,
      capture: () => Promise.resolve(),
      environment: { JUDGE_TEST_KEY: 'fixture-only' },
    });
    const healthy = randomUUID();
    await coordinator.handleRequest(
      { event: 'model_admit', harbor_trial_id: trial.harbor_trial_id, phase: 'task' },
      healthy,
    );
    const outcomes = [];
    for (let index = 0; index < 100; index++) {
      const id = randomUUID();
      const pending = coordinator.handleRequest(
        { event: 'model_admit', harbor_trial_id: trial.harbor_trial_id, phase: 'debrief' },
        id,
      );
      const cancel = {
        event: 'model_cancel',
        harbor_trial_id: trial.harbor_trial_id,
        admission_id: id,
      };
      const results = await Promise.allSettled([
        pending,
        coordinator.handleRequest(cancel, randomUUID()),
      ]);
      outcomes.push(results.map((result) => result.status));
      await coordinator.handleRequest(cancel, randomUUID());
    }
    await expect(
      coordinator.handleRequest(
        { event: 'model_cancel', harbor_trial_id: randomUUID(), admission_id: healthy },
        randomUUID(),
      ),
    ).rejects.toThrow(/does not belong/u);
    await coordinator.handleRequest(
      {
        event: 'model_release',
        harbor_trial_id: trial.harbor_trial_id,
        admission_id: healthy,
      },
      randomUUID(),
    );
    expect({
      outcomes,
      stopped: coordinator.signal.aborted,
      errors: await coordinator.settle(),
    }).toStrictEqual({
      outcomes: Array.from({ length: 100 }, () => ['rejected', 'fulfilled']),
      stopped: false,
      errors: [],
    });
  } finally {
    await coordinator?.settle();
    await rm(home, { recursive: true, force: true });
  }
});
