import type { Database } from '../../../database/connection.ts';
import {
  pinAnalysisReviewer,
  requestAnalysisPlacement,
  recordAnalysisPod,
  stopAnalysisReviewer,
  releaseAnalysisReviewer,
} from '../reviewer.ts';
import { withAnalysisController, finishAnalysis } from '../controller.ts';
import type { ReviewerOwner } from '../../executions/controller/reviewers/owner.ts';

export const analysisReviewerOwner = (pool: Database): ReviewerOwner => ({
  pin: (scope, trial, value) => pinAnalysisReviewer(pool, scope, { trial, reviewer: value }),
  requestPlacement: (scope, trial) => requestAnalysisPlacement(pool, scope, trial),
  recordPod: (scope, trial, identity) => recordAnalysisPod(pool, scope, { trial, identity }),
  stop: (scope, trial, proof) => stopAnalysisReviewer(pool, scope, { trial, proof }),
  release: (scope, trial, proof) => releaseAnalysisReviewer(pool, scope, { trial, proof }),
  uncertain: (scope) =>
    finishAnalysis(pool, scope, {
      status: 'recovery_required',
      message: 'Retain the original reviewer; no model replay is authorized.',
    }),
  read: (scope, trial) =>
    withAnalysisController(pool, scope, (_client, row) =>
      Promise.resolve(
        row.anchor?.trial_id === trial
          ? { reviewer: row.reviewer, checkpoint: row.output }
          : undefined,
      ),
    ),
});
