import type { z } from 'zod';
import type { workerSavedCheckpointSchema } from '../rerun/checkpoint.schema.ts';
import { savedCheckpointLimits } from '../capture/limits.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { EvalConfig } from '../../config/eval-config.schema.ts';
import type { trialSelectionSchema } from '../execution.schema.ts';
import { gradeCheckpointFits } from '../grading/capacity.ts';

/** Reserve new state/grade files and the full bounded reviewer file set before admission. */
export const judgeCheckpointFits = (
  baseline: Pick<
    z.infer<typeof workerSavedCheckpointSchema>,
    'redaction_checked' | 'files' | 'attempts'
  >,
  trials: number,
  reviews: number,
) => {
  const files = trials * 2 + reviews * 6;
  return (
    trials >= 1 &&
    reviews >= 1 &&
    gradeCheckpointFits(baseline) &&
    canonicalJson(toJsonValue(baseline)).bytes.byteLength + 80 * 1024 + files * 512 <=
      savedCheckpointLimits.metadata
  );
};

export const assignedReviewCount = (
  config: { scenarios: Pick<EvalConfig['scenarios'][number], 'id' | 'expectations'>[] },
  selected: Pick<z.infer<typeof trialSelectionSchema>, 'trial_id' | 'scenario_id'>[],
  trials: { trial_id: string }[],
) =>
  trials.reduce(
    (count, trial) =>
      count +
      (config.scenarios.find(
        (scenario) =>
          scenario.id === selected.find((entry) => entry.trial_id === trial.trial_id)?.scenario_id,
      )?.expectations?.length ?? 0),
    0,
  );
