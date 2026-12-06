import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { parseJson } from '@malm/contracts';
import { taskEvidenceHandoffSchema, type TrialRecord } from '@malm/eval-contracts';
import { resolveEvidencePath } from '../utils/read-evidence-file.ts';
import type { ReviewEvidenceInput } from './review-evidence.schema.ts';

/** Active snapshots require a persisted task handoff bound to the current native execution. */
export const readScenarioHandoff = async (
  input: ReviewEvidenceInput,
  executionId: string,
  trial?: TrialRecord,
) => {
  if (!input.taskExecutionId) {
    return undefined;
  }
  if (!trial?.harbor_directory) {
    throw new Error('The task evidence handoff has no native directory.');
  }
  const path = join(
    relative(input.runDirectory, trial.harbor_directory),
    'steps/task/malm-outcome.json',
  );
  const handoff = taskEvidenceHandoffSchema.parse(
    parseJson(await readFile(await resolveEvidencePath(input.runDirectory, path), 'utf8')),
  );
  if (
    handoff.execution_id !== executionId ||
    handoff.trial_id !== trial.trial_id ||
    handoff.task_execution_id !== input.taskExecutionId ||
    trial.harbor_trial_id !== input.taskExecutionId
  ) {
    throw new Error('The task evidence handoff does not match the current execution.');
  }
  return { path, gaps: handoff.capture_gaps };
};
