import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { enoentErrorSchema } from './finalize-trials.schema.ts';
import { parseJson, type RuntimeValue } from '@malm/contracts';
import { trialRecordSchema, type TrialRecord, type RunError } from '@malm/eval-contracts';
import { saveTrialRecord, trialAttemptDirectory } from '../storage/trial-storage.ts';
import { describeExecutionError, evalErrors } from './errors.ts';

/** Finalize independently: one unreadable record must not prevent saving the others. */
export const finalizeTrials = async (
  directory: string,
  scheduled: TrialRecord[],
  status: 'completed' | 'failed' | 'cancelled',
  harborLaunched: boolean,
) => {
  const trials: TrialRecord[] = [];
  const errors: RunError[] = [];
  for (const expected of scheduled) {
    const path = join(trialAttemptDirectory(directory, expected), 'trial.json');
    try {
      const text = await readFile(path, 'utf8').catch((error: RuntimeValue) => {
        if (!harborLaunched && enoentErrorSchema.safeParse(error).success) {
          return null;
        }
        throw error;
      });
      let trial = text === null ? expected : trialRecordSchema.parse(parseJson(text));
      if (
        trial.execution_id !== expected.execution_id ||
        trial.trial_id !== expected.trial_id ||
        trial.attempt !== expected.attempt ||
        trial.scenario_id !== expected.scenario_id ||
        trial.coding_agent_index !== expected.coding_agent_index ||
        trial.repetition !== expected.repetition
      ) {
        throw new Error('Trial identity mismatch');
      }
      if (trial.status === 'queued' || trial.status === 'running') {
        trial = {
          ...trial,
          status:
            trial.status === 'queued'
              ? 'not_started'
              : status === 'cancelled'
                ? 'cancelled'
                : 'failed',
          finished_at: new Date().toISOString(),
          reason:
            trial.status === 'queued'
              ? `The run ended (${status}) before this trial started.`
              : `The run ended (${status}) without a final trial event. Evidence may be incomplete.`,
        };
        await saveTrialRecord(directory, trial);
      }
      trials.push(trial);
    } catch (error) {
      const fallback = evalErrors.trialFinalizationFailed(
        expected.execution_id,
        expected.trial_id,
        path,
      );
      errors.push(error instanceof Error ? describeExecutionError(error, fallback) : fallback);
    }
  }
  return { trials, errors };
};
