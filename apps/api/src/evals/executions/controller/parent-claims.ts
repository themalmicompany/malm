import { controllerPreparationResources } from '@malm/eval-contracts';
import {
  automaticJudgeResources,
  claimAutomaticJudge,
  pendingAutomaticJudges,
} from './actions/automatic-judge.ts';
import { pendingControllerPreparations } from './actions/ownership.ts';
import { claimControllerPreparation } from './actions/preparation.ts';
import {
  claimControllerReport,
  claimUnownedControllerReport,
  pendingControllerReports,
} from './actions/report.ts';
import { claimControllerSavedAction, pendingControllerSavedActions } from './actions/saved.ts';
import type { ControllerLoop } from './loop-state.ts';
import { automaticReviewExclusions } from './reviews.ts';
import type { ParentReservation } from './runtime/capacity.ts';
import { controllerHasHeadroom } from './runtime/capacity.ts';

export const availableSavedReviewers = async (
  loop: ControllerLoop,
  resources: ParentReservation['resources'],
) => {
  const { config, pool, scopes, parentActions } = loop;
  let available = 0;
  let upper = resources.concurrency;
  while (available < upper) {
    const concurrency = Math.ceil((available + upper) / 2);
    if (
      await controllerHasHeadroom(config, pool, {
        scopes: scopes.values(),
        admission: false,
        actions: parentActions.values(),
        next: { resources: { ...resources, concurrency }, phase: 'saved' },
      })
    ) {
      available = concurrency;
    } else {
      upper = concurrency - 1;
    }
  }
  return available;
};

/** The automatic review candidates this controller may claim now; none without headroom. */
const automaticReviewCandidates = async (loop: ControllerLoop) => {
  const { config, pool, scopes, parentActions, parentJobs, retryAfter } = loop;
  if (
    !(await controllerHasHeadroom(config, pool, {
      scopes: scopes.values(),
      admission: false,
      actions: parentActions.values(),
      next: { resources: automaticJudgeResources, phase: 'saved' },
    }))
  ) {
    return [];
  }
  const { executions: excludedExecutions, reviews: excludedReviews } = automaticReviewExclusions([
    ...parentJobs.keys(),
    ...retryAfter.keys(),
  ]);
  return pendingAutomaticJudges(pool, config.CONTROLLER_ID, {
    executions: excludedExecutions,
    reviews: excludedReviews,
  });
};

const claimAutomaticReview = async (loop: ControllerLoop, admitting: boolean) => {
  const { config, pool, report } = loop;
  let parent;
  for (const candidate of await automaticReviewCandidates(loop)) {
    const { trial_id: trial, recovering, ...scope } = candidate;
    if (!recovering && !admitting && config.CONTROLLER_ADMISSION_ENABLED !== '1') {
      continue;
    }
    try {
      parent =
        (await claimAutomaticJudge(
          pool,
          { scope, trial },
          { artifact: config.CONTROLLER_RUNTIME_SHA256, admitting },
        )) ?? undefined;
      if (parent) {
        break;
      }
    } catch (error) {
      await report(error, scope);
    }
  }
  return parent;
};

const claimPendingReport = async (loop: ControllerLoop) => {
  const { config, pool, scopes, parentActions, parentJobs, retryAfter, report } = loop;
  let parent;
  if (
    await controllerHasHeadroom(config, pool, {
      scopes: scopes.values(),
      admission: false,
      actions: parentActions.values(),
    })
  ) {
    for (const pending of await pendingControllerReports(pool, config.CONTROLLER_ID)) {
      const key = 'parent:' + pending.execution_id;
      if (parentJobs.has(key) || retryAfter.has(key)) {
        continue;
      }
      try {
        parent =
          (await claimUnownedControllerReport(pool, pending, config.CONTROLLER_RUNTIME_SHA256)) ??
          (await claimControllerReport(pool, pending));
        break;
      } catch (error) {
        retryAfter.set(key, Date.now() + 10000);
        await report(error);
      }
    }
  }
  return parent;
};

const claimSavedAction = async (loop: ControllerLoop) => {
  const { config, pool, parentJobs, retryAfter } = loop;
  let parent;
  for (const candidate of await pendingControllerSavedActions(pool, config.CONTROLLER_ID)) {
    const { resources, ...pending } = candidate;
    if (
      parentJobs.has('parent:' + pending.execution_id) ||
      retryAfter.has('parent:' + pending.execution_id)
    ) {
      continue;
    }
    const available = await availableSavedReviewers(loop, resources);
    if (!available) {
      continue;
    }
    const claimed = await claimControllerSavedAction(pool, pending, {
      artifact: config.CONTROLLER_RUNTIME_SHA256,
      concurrency: available,
    });
    if (claimed) {
      parent = claimed;
      break;
    }
  }
  return parent;
};

const claimPendingPreparation = async (loop: ControllerLoop) => {
  const { config, pool, scopes, parentActions, parentJobs } = loop;
  let parent;
  if (
    await controllerHasHeadroom(config, pool, {
      scopes: scopes.values(),
      admission: true,
      actions: parentActions.values(),
      next: { resources: controllerPreparationResources, phase: 'preparation' },
    })
  ) {
    for (const pending of await pendingControllerPreparations(pool, config.CONTROLLER_ID)) {
      if (parentJobs.has('parent:' + pending.execution_id)) {
        continue;
      }
      const claimed = await claimControllerPreparation(pool, pending, {
        artifact: config.CONTROLLER_RUNTIME_SHA256,
        resources: controllerPreparationResources,
      });
      if (claimed) {
        parent = claimed;
        break;
      }
    }
  }
  return parent;
};

/** Claim new parent work in priority order: automatic review, report, saved, preparation. */
export const claimNewParentAction = async (loop: ControllerLoop, admitting: boolean) => {
  let parent = await claimAutomaticReview(loop, admitting);
  if (!parent && loop.config.CONTROLLER_ADMISSION_ENABLED === '1') {
    parent = await claimPendingReport(loop);
  }
  if (!parent && admitting) {
    parent = await claimSavedAction(loop);
  }
  if (!parent && admitting) {
    parent = await claimPendingPreparation(loop);
  }
  return parent;
};
