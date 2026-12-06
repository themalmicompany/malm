import type { z } from 'zod';
import { ApiError } from '@malm/contracts';
import type { workerCaptureManifestSchema } from '@malm/eval-contracts';
import type { workerExecutionRowSchema } from '../worker.schema.ts';

export const capturePrefix = (
  row: Pick<z.infer<typeof workerExecutionRowSchema>, 'org_id' | 'evaluation_id' | 'id'>,
) => `orgs/${row.org_id}/evaluations/${row.evaluation_id}/executions/${row.id}`;
export const validateNativeFileScope = (
  manifest: Pick<z.infer<typeof workerCaptureManifestSchema>, 'files'>,
  selected: z.infer<typeof workerExecutionRowSchema>['selected_trials'],
) => {
  for (const file of manifest.files) {
    const match = /^trials\/([^/]+)\/attempts\/([1-9][0-9]*)\//u.exec(file.path);
    if (
      (!match &&
        !/^(?:grades|judgments)\/[^/]+\//u.test(file.path) &&
        !/^(?:execution\.json$|execution\/|evidence\/|results\/|runtime\.json$)/u.test(
          file.path,
        )) ||
      (/^(?:grades|judgments)\/[^/]+\//u.test(file.path) &&
        !selected.some((trial) => file.path.split('/')[1] === trial.trial_id)) ||
      (match &&
        !selected.some(
          (trial) => trial.trial_id === match[1] && String(trial.attempt) === match[2],
        ))
    ) {
      throw new ApiError(
        409,
        'TRIAL_CHECKPOINT_SCOPE_INVALID',
        'Checkpoint file is outside selected work.',
      );
    }
  }
};
