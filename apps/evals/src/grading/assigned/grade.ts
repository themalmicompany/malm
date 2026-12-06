import { readFile } from 'node:fs/promises';
import { evidenceDigest } from '../../evidence/review/package-evidence.ts';
import { gradeIndependentTrial } from '../independent/grade-independent-trial.ts';
import type { AssignedGrading } from './assignment.schema.ts';
import { loadAssignedTrials } from './selection.ts';

/** Grade pinned saved attempts without launching tasks or promoting a result pointer. */
export const gradeAssignedTrials = async (
  directory: string,
  input: AssignedGrading,
  signal?: AbortSignal,
) => {
  const { run, selected } = await loadAssignedTrials(directory, input, signal);
  const revisions = [];
  for (const { assignment, trial } of selected) {
    signal?.throwIfAborted();
    const result = await gradeIndependentTrial(
      directory,
      run,
      trial,
      assignment,
      assignment.judge_state,
    );
    revisions.push({
      trial_id: trial.trial_id,
      attempt: trial.attempt,
      grade_id: result.grade.grade_id,
      created_at: result.grade.created_at,
      result: result.result,
      path: result.path,
      sha256: evidenceDigest(await readFile(result.path)),
    });
  }
  signal?.throwIfAborted();
  return revisions;
};
