import type { Database } from '../../../../database/connection.ts';
import {
  pinControllerReviewer,
  requestControllerReviewerPlacement,
  recordControllerReviewerPod,
  stopControllerReviewer,
  releaseControllerReviewer,
  markControllerReviewerUncertain,
} from '../actions/reviewer.ts';
import { readControllerSavedWork } from '../actions/saved.ts';
import type { ReviewerOwner } from '../reviewers/owner.ts';

export const savedReviewerOwner = (pool: Database): ReviewerOwner => ({
  pin: (scope, trial, value) => pinControllerReviewer(pool, { scope, trial }, value),
  requestPlacement: (scope, trial) => requestControllerReviewerPlacement(pool, scope, trial),
  recordPod: (scope, trial, identity) =>
    recordControllerReviewerPod(pool, { scope, trial }, identity),
  stop: (scope, trial, proof) => stopControllerReviewer(pool, { scope, trial }, proof),
  release: (scope, trial, proof) => releaseControllerReviewer(pool, { scope, trial }, proof),
  uncertain: (scope, trial) => markControllerReviewerUncertain(pool, scope, trial),
  read: async (scope, trial) =>
    (await readControllerSavedWork(pool, scope, trial)).trials.find(
      (item) => item.trial_id === trial,
    ),
});
