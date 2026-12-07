import {
  independentJudgingSummarySchema,
  type EvalRunRecord,
  type TrialRecord,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { judgeStateReferenceSchema } from './state-reference.schema.ts';
import { readAutomaticJudgeState } from './read-automatic-state.ts';

/** Project operational progress only; a completed review count is not an accuracy claim. */
export const readReviewProgress = async (
  directory: string,
  execution: EvalRunRecord,
  trial: TrialRecord,
  owner: 'live' | 'stopped' | 'unknown',
  reference?: z.infer<typeof judgeStateReferenceSchema>,
) => {
  const required =
    execution.config.scenarios.find((scenario) => scenario.id === trial.scenario_id)?.expectations
      ?.length ?? 0;
  const summary = independentJudgingSummarySchema.parse({
    status: required ? 'pending' : 'not_required',
    advisory: false,
    required,
    completed: 0,
    task_execution_id: trial.harbor_trial_id ?? null,
    task_finished_at: null,
    evidence_ready_at: null,
    queued_at: null,
    started_at: null,
    finished_at: null,
    message: null,
  });
  if (!required) {
    return { summary, recorded: false };
  }
  const source = await readAutomaticJudgeState(directory, execution, trial, reference);
  if (source.status !== 'available') {
    summary.status =
      source.reason === 'invalid'
        ? 'error'
        : execution.status === 'running' && owner !== 'stopped'
          ? 'pending'
          : owner === 'stopped'
            ? 'interrupted'
            : 'unavailable';
    summary.message =
      summary.status === 'pending'
        ? 'The task evidence handoff has not completed.'
        : 'No validated independent review state is available for this execution. Preserve the saved evidence before recovery.';
    return { summary, recorded: source.reason !== 'missing' };
  }
  const state = source.data;
  summary.status = state.status === 'superseded' ? 'unavailable' : state.status;
  summary.completed = state.reviews.filter((review) => review.status === 'completed').length;
  summary.task_finished_at = state.task_finished_at;
  summary.evidence_ready_at = state.evidence_ready_at;
  summary.queued_at = state.queued_at;
  summary.started_at = state.started_at;
  summary.finished_at = state.finished_at;
  summary.message = state.error;
  if (state.status === 'queued' && state.started_at === null) {
    summary.status = 'pending';
    summary.message = 'Awaiting independent review. Run malm execution review on the saved trial.';
  } else if (
    ['capturing', 'queued', 'running'].includes(state.status) &&
    (execution.status !== 'running' || owner === 'stopped')
  ) {
    summary.status = 'interrupted';
    summary.message =
      'The execution owner stopped before these reviews settled. Verify that the runtime and reviewer containers have stopped before explicit recovery; completed siblings remain saved.';
  }
  return { summary, recorded: true };
};
