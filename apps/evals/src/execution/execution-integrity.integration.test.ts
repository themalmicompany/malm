import { v4 as randomUUID } from 'uuid';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { candidate, config } from './rerun.fixture.ts';
import { createEvalRun, finishEvalRun, readRunRecord } from '../storage/execution-storage.ts';
import { readTrialRecords, saveTrialRecord } from '../storage/trial-storage.ts';
import { enumerateTrials } from './enumerate-trials.ts';
import { createTrialLifecycleRecorder } from './harbor/record-trial-lifecycle.ts';
import { writeScenarioTasks } from './harbor/write-scenario-tasks.ts';

const savedExecution = async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-execution-integrity-'));
  vi.stubEnv('MALM_HOME', root);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  const run = await createEvalRun({ config, candidate });
  for (const trial of enumerateTrials(run.record.execution_id, config)) {
    await saveTrialRecord(run.directory, trial);
  }
  await finishEvalRun(run.directory, run.record, { status: 'completed' });
  return {
    ...run,
    record: await readRunRecord(run.directory),
    trials: await readTrialRecords(run.directory),
  };
};

test('an outcome without a start event is rejected without changing saved execution records', async () => {
  const run = await savedExecution();
  const record = await createTrialLifecycleRecorder(run.directory);
  await expect(
    record({
      event: 'trial_finished',
      harbor_trial_id: randomUUID(),
      timestamp: new Date().toISOString(),
      execution_failed: false,
    }),
  ).rejects.toMatchObject({
    message:
      'The runtime reported a trial outcome before its start event. Preserve the evidence; this trial cannot be associated with a scheduled trial reliably.',
  });
  expect(await readRunRecord(run.directory)).toStrictEqual(run.record);
  expect(await readTrialRecords(run.directory)).toStrictEqual(run.trials);
});

test('task instructions preserve authored text and debrief quotes it without interpolation', async () => {
  const run = await savedExecution();
  const scenario = config.scenarios[0];
  expect.assert(scenario);
  const prompt = 'Keep this attempt and {{expectations}} as quoted context.';
  const [task] = await writeScenarioTasks({
    directory: join(run.directory, 'execution'),
    evaluationDirectory: run.directory,
    preparationEvidenceDirectory: join(run.directory, 'evidence/preparation'),
    config: { ...config, scenarios: [{ ...scenario, prompt }] },
    candidate,
  });
  expect.assert(task);
  const instruction = await readFile(join(task, 'steps/debrief/instruction.md'), 'utf8');
  expect.assert(instruction.includes(`Original task (quoted context): ${JSON.stringify(prompt)}`));
  expect(instruction).not.toMatch(/expectation_id|"expectation_review"|self-review/u);
  expect(await readFile(join(task, 'steps/task/instruction.md'), 'utf8')).toStrictEqual(prompt);
  expect(await readRunRecord(run.directory)).toStrictEqual(run.record);
  expect(await readTrialRecords(run.directory)).toStrictEqual(run.trials);
});
