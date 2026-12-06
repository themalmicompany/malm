import type { EvalAuthMethod, RunError, TrialRecord } from '@malm/eval-contracts';
import { readTrialInterruption } from '../results/interruption/index.ts';

/**
 * Replace an incomplete-trial failure only when every failed trial is an
 * interruption. A thrown Harbor/Docker failure stays as it is. With mixed quota
 * and revoked trials, the earliest failed trial's interruption decides.
 */
export const selectPlanInterruptionFailure = async (
  directory: string,
  authMethod: EvalAuthMethod,
  failure: RunError | undefined,
  trials: ReadonlyArray<TrialRecord>,
  reviewFailed: boolean,
): Promise<{ failure: RunError | undefined; replaced: RunError | null }> => {
  if (reviewFailed || failure?.code !== 'EVAL_TRIAL_OUTCOME_INCOMPLETE') {
    return { failure, replaced: null };
  }
  const failedTrials = trials.filter((trial) => trial.status === 'failed');
  if (failedTrials.length === 0) {
    return { failure, replaced: null };
  }
  const interruptions = await Promise.all(
    failedTrials.map((trial) => readTrialInterruption(directory, trial, authMethod)),
  );
  const [first] = interruptions;
  if (!first || interruptions.some((interruption) => interruption === null)) {
    return { failure, replaced: null };
  }
  return { failure: first, replaced: failure };
};
