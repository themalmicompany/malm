import { v4 as randomUUID } from 'uuid';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { runRecordSchema } from '@malm/eval-contracts';
import { createJudgeFixture } from '../review.fixture.ts';
import { readTrialRecords, saveTrialRecord } from '../../storage/trial-storage.ts';
import { createTaskReviewQueue } from './task-reviews.ts';

test('a task snapshot that cannot be finalized reports its cause', async () => {
  const home = await mkdtemp(join(tmpdir(), 'review-snapshot-error-'));
  vi.stubEnv('MALM_HOME', home);
  try {
    const fixture = await createJudgeFixture(home);
    const trial = (await readTrialRecords(fixture.directory))[0];
    expect.assert(trial?.harbor_directory);
    trial.status = 'completed';
    trial.harbor_trial_id = randomUUID();
    await saveTrialRecord(fixture.directory, trial);
    // A CLI interface whose task never ran the CLI leaves no recorder directory.
    const record = runRecordSchema.parse({
      ...fixture.run,
      config: {
        ...fixture.run.config,
        interface: { kind: 'cli', command: 'malm', readiness_args: ['--version'] },
        source: { kind: 'npm', package: 'malm-fixture', version: '1.0.0' },
      },
    });
    const queue = createTaskReviewQueue({
      run: { directory: fixture.directory, record },
      concurrency: 1,
      environment: {},
      signal: new AbortController().signal,
      capture: () => Promise.resolve(),
    });
    await queue.ready(
      {
        event: 'task_evidence_ready',
        harbor_trial_id: trial.harbor_trial_id,
        timestamp: new Date().toISOString(),
        outcome: 'completed',
        step_result: { step_name: 'task' },
      },
      trial,
    );
    const errors = await queue.settle();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Cause: CLI_RECORDER_EVIDENCE_MISSING');
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
