import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { parseJson } from '@malm/contracts';
import { runRecordSchema, trialRecordSchema, trialForId } from '@malm/eval-contracts';
import { evidenceDigest } from '../../evidence/review/package-evidence.ts';
import { resolveEvidencePath } from '../../evidence/utils/read-evidence-file.ts';
import { trialAttemptDirectory } from '../../storage/trial-storage.ts';
import { assignedGradingSchema, type AssignedGrading } from './assignment.schema.ts';

export const loadAssignedTrials = async (
  directory: string,
  input: AssignedGrading,
  signal?: AbortSignal,
) => {
  const work = assignedGradingSchema.parse(input);
  if (!isAbsolute(directory)) {
    throw new Error('Assigned grading requires an absolute saved execution directory.');
  }
  signal?.throwIfAborted();
  const source = await readFile(await resolveEvidencePath(directory, 'execution.json'));
  const run = runRecordSchema.parse(parseJson(source.toString('utf8')));
  if (
    evidenceDigest(source) !== work.execution_sha256 ||
    run.execution_id !== work.execution_id ||
    run.status === 'running'
  ) {
    throw new Error('Assigned grading requires the exact finalized execution snapshot.');
  }
  const selected = [];
  for (const assignment of work.trials) {
    signal?.throwIfAborted();
    const path = relative(
      directory,
      join(trialAttemptDirectory(directory, assignment), 'trial.json'),
    );
    const bytes = await readFile(await resolveEvidencePath(directory, path));
    const trial = trialRecordSchema.parse(parseJson(bytes.toString('utf8')));
    const expected = run.trials
      ? run.trials.find((entry) => entry.trial_id === assignment.trial_id)
      : trialForId(run.execution_id, run.config, assignment.trial_id);
    if (
      evidenceDigest(bytes) !== assignment.trial_sha256 ||
      trial.execution_id !== run.execution_id ||
      trial.trial_id !== assignment.trial_id ||
      trial.attempt !== assignment.attempt ||
      !expected ||
      trial.scenario_id !== expected.scenario_id ||
      trial.coding_agent_index !== expected.coding_agent_index ||
      trial.repetition !== expected.repetition ||
      ['queued', 'running'].includes(trial.status)
    ) {
      throw new Error('Assigned grading requires the exact terminal trial attempt snapshot.');
    }
    selected.push({ assignment, trial });
  }
  return { work, run, selected };
};
