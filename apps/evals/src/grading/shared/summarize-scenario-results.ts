import type { ScenarioResult } from './scenario-result.ts';

/** Each scheduled scenario × agent × repetition has equal weight. */
export const summarizeScenarioResults = (
  trials: Array<{ execution_id: string; trial_id: string; result: ScenarioResult }>,
) => {
  const identities = new Set<string>();
  const counts = {
    passed: 0,
    failed: 0,
    ungradable: 0,
    errors: 0,
    not_graded: 0,
    total: trials.length,
  };
  for (const trial of trials) {
    const identity = JSON.stringify([trial.execution_id, trial.trial_id]);
    if (identities.has(identity)) {
      throw new Error(
        `Trial ${trial.trial_id} appears twice. Select one grade per trial before summarizing results.`,
      );
    }
    identities.add(identity);
    if (trial.result === 'error') {
      counts.errors += 1;
    } else {
      counts[trial.result] += 1;
    }
  }
  const graded = counts.passed + counts.failed;
  return {
    ...counts,
    graded,
    pass_rate: graded ? (counts.passed / graded) * 100 : null,
    coverage: counts.total ? (graded / counts.total) * 100 : null,
  };
};
