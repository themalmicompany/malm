import { ApiError } from '@malm/contracts';
import { markControllerReviewerUncertain } from '../actions/reviewer.ts';
import { readControllerSavedWork } from '../actions/saved.ts';
import { markControllerActionUncertain } from '../actions/ownership.ts';
import { markAutomaticJudgeUncertain } from '../actions/automatic-judge.ts';
import { recoverUnstartedReviewer, stopSavedReviewer } from '../reviewers/runtime.ts';
import { savedReviewerOwner } from './reviewer-owner.ts';
import type { SavedActionContext, SavedTrialRow } from './context.ts';

type FailedAction = Omit<SavedActionContext, 'reviewing'>;

/** Stop a launched reviewer; discard one that was only placed. */
const settleRetainedReviewer = async (run: FailedAction, trial: SavedTrialRow) => {
  const reviewer = trial.reviewer;
  if (!reviewer || reviewer.release_proof) {
    return;
  }
  const owner = savedReviewerOwner(run.pool);
  if (reviewer.launch_requested) {
    await stopSavedReviewer(
      { config: run.runtime, owner, scope: run.scope },
      { trial: trial.trial_id, reviewer },
    );
    return;
  }
  if (!reviewer.placement_requested) {
    return;
  }
  // A placed reviewer that was never launched holds no evidence: discard it
  // now instead of leaving it to its staging timeout.
  try {
    await recoverUnstartedReviewer(
      { config: run.runtime, owner, scope: run.scope },
      { trial: trial.trial_id, reviewer },
      run.config,
    );
  } catch (cleanup) {
    // Keep the attempt's own error; the next attempt retries this discard.
    console.error(
      JSON.stringify({
        event: 'controller_reviewer_discard_failed',
        execution_id: run.scope.execution_id,
        trial_id: trial.trial_id,
        ...(cleanup instanceof ApiError ? { code: cleanup.code } : {}),
      }),
    );
  }
};

/** Lease loss stops original reviewer processes but never authorizes replacement or deletion. */
export const settleFailedAction = async (run: FailedAction) => {
  const { pool, scope, action } = run;
  await (action.automatic_trial_id
    ? markAutomaticJudgeUncertain(pool, scope, action.automatic_trial_id)
    : markControllerActionUncertain(pool, scope));
  const retained = await readControllerSavedWork(pool, scope, action.automatic_trial_id);
  for (const trial of retained.trials) {
    if (trial.reviewer?.launch_requested && !trial.reviewer.release_proof) {
      await markControllerReviewerUncertain(pool, scope, trial.trial_id);
    }
  }
  for (const unit of new Set(retained.trials.map((trial) => run.trialUnit(trial.trial_id)))) {
    await run.confirm(unit);
  }
  for (const trial of retained.trials) {
    await settleRetainedReviewer(run, trial);
  }
};

/** A failed parallel trial settles its reviewer before its slot is freed. */
export const settleFailedSlot = async (run: SavedActionContext, trial: SavedTrialRow) => {
  await run.confirm(run.trialUnit(trial.trial_id));
  const owner = savedReviewerOwner(run.pool);
  const retained = await owner.read(run.scope, trial.trial_id);
  if (retained?.reviewer?.launch_requested && !retained.reviewer.release_proof) {
    await markControllerReviewerUncertain(run.pool, run.scope, trial.trial_id);
    await stopSavedReviewer(
      { config: run.runtime, owner, scope: run.scope },
      { trial: trial.trial_id, reviewer: retained.reviewer },
    );
  } else if (retained?.reviewer) {
    await recoverUnstartedReviewer(
      { config: run.runtime, owner, scope: run.scope },
      { trial: trial.trial_id, reviewer: retained.reviewer },
      run.config,
    );
  }
};
