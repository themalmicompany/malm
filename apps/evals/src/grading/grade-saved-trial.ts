import { readRunRecord } from '../storage/execution-storage.ts';
import { readTrialRecords } from '../storage/trial-storage.ts';
import { gradeIndependentTrial } from './independent/grade-independent-trial.ts';

/** Offline regrading uses saved execution inputs and evidence, never current config or live APIs. */
export const gradeSavedTrial = async (directory: string, trialId: string) => {
  const run = await readRunRecord(directory);
  const trials = await readTrialRecords(directory);
  const trial = trials.find((entry) => entry.trial_id === trialId);
  if (!trial) {
    throw new Error(
      `Trial ${trialId} is not recorded in this execution. Select a trial from the saved results before regrading.`,
    );
  }
  if (trial.status === 'running' || trial.status === 'queued') {
    throw new Error(
      'This trial is still active. Wait until it finishes before saving a grading revision.',
    );
  }
  return gradeIndependentTrial(directory, run, trial);
};
