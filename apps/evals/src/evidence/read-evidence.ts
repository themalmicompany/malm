import { join, relative } from 'node:path';
import { trialRecordSchema, type TrialRecord } from '@malm/eval-contracts';
import { readHarborEvidence, readHarborTrajectory } from './harbor/read-harbor-evidence.ts';
import { harborEvidenceLayout } from './harbor/evidence-layout.ts';
import { readDebrief } from './debrief/read-debrief.ts';
import { resolveEvidencePath } from './utils/read-evidence-file.ts';
import { readRunRecord } from '../storage/execution-storage.ts';

export const readTrialEvidence = async (executionDirectory: string, trial: TrialRecord) => {
  const record = trialRecordSchema.parse(trial);
  const execution = await readRunRecord(executionDirectory);
  if (execution.execution_id !== record.execution_id) {
    throw new Error(
      'The selected trial belongs to another execution. Read it using its recorded execution directory; evidence from different executions must not be combined.',
    );
  }
  const scenario = execution.config.scenarios.find(
    (scenario) => scenario.id === record.scenario_id,
  );
  const configuredPreparation = scenario?.preparation;
  const preparationPath = join('evidence', 'preparation', record.scenario_id);
  const preparation = configuredPreparation
    ? await resolveEvidencePath(executionDirectory, preparationPath)
        .then(() => ({ status: 'available' as const, path: preparationPath }))
        .catch(() => ({ status: 'unavailable' as const, path: preparationPath }))
    : null;
  if (!record.harbor_directory) {
    return {
      trial: record,
      preparation,
      harbor: {
        status: record.status === 'queued' ? 'pending' : 'unavailable',
        reason: 'No runtime directory was recorded for this trial.',
      },
    };
  }
  const path = relative(executionDirectory, record.harbor_directory);
  // Validate the association before constructing references to any source.
  try {
    await resolveEvidencePath(executionDirectory, path);
  } catch {
    return {
      trial: record,
      preparation,
      harbor: {
        status: record.status === 'running' ? 'pending' : 'unavailable',
        reason:
          'The recorded runtime directory is missing, inaccessible, or outside this execution.',
      },
    };
  }
  const active = record.status === 'running';
  const [harbor, trajectory] = await Promise.all([
    readHarborEvidence(executionDirectory, path, active),
    readHarborTrajectory(
      executionDirectory,
      join(path, harborEvidenceLayout.debriefTrajectory),
      active,
    ),
  ]);
  return {
    trial: record,
    preparation,
    harbor,
    debrief: readDebrief(trajectory, active),
  };
};
