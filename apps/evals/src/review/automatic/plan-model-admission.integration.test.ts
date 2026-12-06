import { v4 as randomUUID } from 'uuid';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { evalConfigSchema, runRecordSchema } from '@malm/eval-contracts';
import { createJudgeFixture } from '../review.fixture.ts';
import { readTrialRecords, saveTrialRecord } from '../../storage/trial-storage.ts';
import { createAutomaticJudgeCoordinator } from './coordinate-run.ts';

test('a Claude plan model admission succeeds without an Anthropic API key', async () => {
  const keyEnv = 'ANTHROPIC_API_KEY';
  const home = await mkdtemp(join(tmpdir(), 'plan-model-admission-'));
  vi.stubEnv('MALM_HOME', home);
  let coordinator: ReturnType<typeof createAutomaticJudgeCoordinator> | undefined;
  try {
    const fixture = await createJudgeFixture(home);
    const config = evalConfigSchema.parse({
      ...fixture.config,
      agents: [
        {
          kind: 'claude',
          model: 'fixture-model',
          auth: { kind: 'api-key', key_env: keyEnv },
        },
      ],
      env: { [keyEnv]: { kind: 'env', from_env: keyEnv } },
      scenarios: fixture.config.scenarios.map((scenario) => ({
        ...scenario,
        expectations: [],
      })),
    });
    const record = runRecordSchema.parse({
      ...fixture.run,
      config,
      status: 'running',
      finished_at: undefined,
    });
    const trial = (await readTrialRecords(fixture.directory))[0];
    expect.assert(trial);
    trial.status = 'running';
    trial.harbor_trial_id = randomUUID();
    await saveTrialRecord(fixture.directory, trial);
    coordinator = createAutomaticJudgeCoordinator({
      run: { directory: fixture.directory, record },
      concurrency: 1,
      capture: () => Promise.resolve(),
      environment: {},
    });
    const admission = randomUUID();
    await expect(
      coordinator.handleRequest(
        { event: 'model_admit', harbor_trial_id: trial.harbor_trial_id, phase: 'task' },
        admission,
      ),
    ).resolves.toStrictEqual({ admission_id: admission });
    await coordinator.handleRequest(
      {
        event: 'model_release',
        harbor_trial_id: trial.harbor_trial_id,
        admission_id: admission,
      },
      randomUUID(),
    );
    expect(await coordinator.settle()).toStrictEqual([]);
  } finally {
    await coordinator?.settle();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

// The removed credential check must not affect an API-key run that has its key.
test('an API-key model admission still succeeds with the key present', async () => {
  const home = await mkdtemp(join(tmpdir(), 'api-key-model-admission-'));
  vi.stubEnv('MALM_HOME', home);
  let coordinator: ReturnType<typeof createAutomaticJudgeCoordinator> | undefined;
  try {
    const fixture = await createJudgeFixture(home);
    const record = runRecordSchema.parse({
      ...fixture.run,
      status: 'running',
      finished_at: undefined,
    });
    const trial = (await readTrialRecords(fixture.directory))[0];
    expect.assert(trial);
    trial.status = 'running';
    trial.harbor_trial_id = randomUUID();
    await saveTrialRecord(fixture.directory, trial);
    coordinator = createAutomaticJudgeCoordinator({
      run: { directory: fixture.directory, record },
      concurrency: 1,
      capture: () => Promise.resolve(),
      environment: { JUDGE_TEST_KEY: 'fixture-key' },
    });
    const admission = randomUUID();
    await expect(
      coordinator.handleRequest(
        { event: 'model_admit', harbor_trial_id: trial.harbor_trial_id, phase: 'task' },
        admission,
      ),
    ).resolves.toStrictEqual({ admission_id: admission });
    await coordinator.handleRequest(
      {
        event: 'model_release',
        harbor_trial_id: trial.harbor_trial_id,
        admission_id: admission,
      },
      randomUUID(),
    );
    expect(await coordinator.settle()).toStrictEqual([]);
  } finally {
    await coordinator?.settle();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
