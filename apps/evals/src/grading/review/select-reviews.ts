import { findEvalRun } from '../../storage/execution-storage.ts';
import { readTrialRecords } from '../../storage/trial-storage.ts';
import type { ReviewSelectionOptions } from './review-options.schema.ts';
import { selectReviewers } from './reviewer-policy.ts';

/** Resolve saved expectations and bounded reviewer chains without starting work. */
export const selectSavedReviews = async (
  executionId: string,
  options: ReviewSelectionOptions = {},
) => {
  const execution = await findEvalRun(executionId);
  if (execution.record.status === 'running') {
    throw new Error('Wait until the saved execution has finalized before reviewing its evidence.');
  }
  const config = options.config ?? {
    ...execution.record.config,
    ...execution.record.reviewer_config,
  };
  const allTrials = await readTrialRecords(execution.directory);
  if (options.trials && new Set(options.trials).size !== options.trials.length) {
    throw new Error('Select each saved trial only once.');
  }
  for (const id of options.trials ?? []) {
    if (!allTrials.some((trial) => trial.trial_id === id)) {
      throw new Error(`Trial ${id} is not recorded in this execution.`);
    }
  }
  const trials = allTrials.filter(
    (trial) => !options.trials || options.trials.includes(trial.trial_id),
  );
  const reviews = trials.flatMap((trial) => {
    if (
      trial.execution_id !== execution.record.execution_id ||
      trial.status === 'queued' ||
      trial.status === 'running'
    ) {
      throw new Error(`Trial ${trial.trial_id} is active or belongs to another execution.`);
    }
    const scenario = execution.record.config.scenarios.find(
      (item) => item.id === trial.scenario_id,
    );
    if (!scenario) {
      throw new Error(`The saved scenario for ${trial.trial_id} is missing.`);
    }
    const task = execution.record.config.agents[trial.coding_agent_index];
    if (!task) {
      throw new Error(`The saved task agent for ${trial.trial_id} is missing.`);
    }
    const reviewers = selectReviewers(config.agents, task, options);
    return (scenario.expectations ?? [])
      .filter((expectation) => !options.expectation || expectation.id === options.expectation)
      .map((expectation) => ({ trial, expectation, reviewers }));
  });
  if (!reviews.length) {
    throw new Error('No saved review expectations match this selection.');
  }
  return {
    ...execution,
    config: { ...config, env: { ...execution.record.config.env, ...config.env } },
    reviews,
    concurrency: config.settings.concurrency,
  };
};
