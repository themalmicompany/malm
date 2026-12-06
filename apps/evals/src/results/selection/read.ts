import { join } from 'node:path';
import { gradeSchema, type EvalRunRecord, type TrialRecord } from '@malm/eval-contracts';
import { getExecutionTrials } from '../../execution/enumerate-trials.ts';
import { readTrialRecords } from '../../storage/trial-storage.ts';
import { readGrades } from '../../storage/grade-storage.ts';
import { readEvidenceJson } from '../../evidence/utils/read-evidence-file.ts';
import { resultRevisionSelectionSchema, type ResultRevisionSelection } from './revision.schema.ts';

export const readResultTrials = async (
  directory: string,
  execution: EvalRunRecord,
  selection?: ResultRevisionSelection,
) => {
  if (!selection) {
    return readTrialRecords(directory);
  }
  const pinned = resultRevisionSelectionSchema.parse(selection);
  const expected = getExecutionTrials(execution).filter(
    (trial) =>
      !execution.selected_trial_ids || execution.selected_trial_ids.includes(trial.trial_id),
  );
  if (
    execution.status === 'running' ||
    pinned.length !== expected.length ||
    pinned.some((trial) => !expected.some((entry) => entry.trial_id === trial.trial_id))
  ) {
    throw new Error('A result revision requires a complete selection from a finalized execution.');
  }
  return readTrialRecords(directory, pinned);
};

export const readResultGrades = async (
  directory: string,
  execution: EvalRunRecord,
  trial: TrialRecord,
  selection?: ResultRevisionSelection,
) => {
  if (!selection) {
    return readGrades(directory, trial.trial_id, execution.status === 'running', {
      execution: trial.harbor_trial_id ?? null,
    });
  }
  const id = selection.find((entry) => entry.trial_id === trial.trial_id)?.grade_id;
  if (!id) {
    return { latest: null, revisions: [] };
  }
  const source = await readEvidenceJson(
    directory,
    join('grades', trial.trial_id, `${id}.json`),
    gradeSchema,
    false,
  );
  if (
    source.status !== 'available' ||
    source.data.grade_id !== id ||
    source.data.execution_id !== execution.execution_id ||
    source.data.trial_id !== trial.trial_id ||
    source.data.basis?.task_execution_id !== (trial.harbor_trial_id ?? null)
  ) {
    throw new Error('The pinned grade is unavailable or belongs to another task attempt.');
  }
  return { latest: source, revisions: [source] };
};
