import type { z } from 'zod';
import { trialForId, type executionSchema } from '@malm/eval-contracts';
import { jsonHash } from '../setup/definition.ts';
import type { savedActionReceiptSchema } from './saved.schema.ts';

type Execution = z.infer<typeof executionSchema>;
type WorkRequest = Execution['work_request'];
type Receipt = z.infer<typeof savedActionReceiptSchema>;
type TrialAttempt = { trial_id: string; attempt: number };

const sortedAttempts = (trials: readonly TrialAttempt[]) =>
  trials
    .map(({ trial_id, attempt }) => ({ trial_id, attempt }))
    .sort((a, b) => a.trial_id.localeCompare(b.trial_id));

const requestDiffers = (work: Exclude<WorkRequest, { action: 'execute' }>, receipt: Receipt) =>
  work.request_id !== receipt.request.request_id ||
  work.request_hash !== receipt.request_sha256 ||
  work.action_revision !== receipt.request.expected_revision + 1 ||
  work.baseline.manifest_sha256 !== receipt.request.baseline_sha256;

/** Grading spends no model budget; only a budgeted judge without a frozen selection may. */
const gradedResponseDiffers = (execution: Execution, receipt: Receipt) => {
  const work = execution.work_request;
  if (work.action !== 'grade' && work.action !== 'judge') {
    return false;
  }
  const budgetedJudge = work.action === 'judge' && !execution.selection_manifest;
  const { model_calls: calls, model_tokens: tokens } = execution.resources;
  return (
    (budgetedJudge ? calls < 1 : calls !== 0) ||
    (budgetedJudge ? tokens < 1 : tokens !== 0) ||
    jsonHash(sortedAttempts(work.grading_revisions)) !== jsonHash(receipt.request.trials)
  );
};

const renderResponseDiffers = (execution: Execution, receipt: Receipt) => {
  const work = execution.work_request;
  return (
    work.action === 'render' &&
    (execution.resources.model_calls !== 0 ||
      execution.resources.model_tokens !== 0 ||
      work.grading_revisions.length !== 0 ||
      jsonHash(sortedAttempts(execution.selection_manifest ? [] : execution.selected_trials)) !==
        jsonHash(receipt.request.trials))
  );
};

const rerunTrialUnselected = (
  execution: Execution,
  trial: Extract<WorkRequest, { action: 'rerun' }>['rerun_trials'][number],
) => {
  if (execution.selection_manifest) {
    const frozen = trialForId(execution.id, execution.config_snapshot, trial.trial_id);
    return (
      !frozen ||
      frozen.scenario_id !== trial.scenario_id ||
      frozen.coding_agent_index !== trial.coding_agent_index ||
      frozen.repetition !== trial.repetition
    );
  }
  return !execution.selected_trials.some((selected) => jsonHash(selected) === jsonHash(trial));
};

const rerunResponseDiffers = (execution: Execution, receipt: Receipt) => {
  const work = execution.work_request;
  return (
    work.action === 'rerun' &&
    (work.rerun_trials.some((trial) => rerunTrialUnselected(execution, trial)) ||
      work.rerun_trials.length !== receipt.request.trials.length ||
      work.rerun_trials.some(
        (trial) =>
          !receipt.request.trials.some(
            (source) => source.trial_id === trial.trial_id && trial.attempt > source.attempt,
          ),
      ))
  );
};

/** True when the accepted work differs from the saved action or its selected attempts. */
export const savedResponseDiffers = (
  execution: Execution,
  receipt: Receipt,
  action: Receipt['action'],
) => {
  const work = execution.work_request;
  return (
    work.action === 'execute' ||
    work.action !== action ||
    requestDiffers(work, receipt) ||
    gradedResponseDiffers(execution, receipt) ||
    renderResponseDiffers(execution, receipt) ||
    rerunResponseDiffers(execution, receipt)
  );
};
