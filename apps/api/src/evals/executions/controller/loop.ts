import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { assertRestrictedRole } from '../../../database/connection.ts';
import type { DatabaseSession } from '../../../database/connection.ts';
import { pendingControllerActionRecoveries } from './actions/ownership.ts';
import { admitTrialAttempts } from './admission.ts';
import { startNextAnalysis } from './analysis-jobs.ts';
import { watchTrialPlacements } from './control.ts';
import type { ControllerLoop } from './loop-state.ts';
import {
  materializeControllerExecution,
  pendingControllerMaterializations,
} from './materialization.ts';
import { readControllerAnalysisWaiting, readControllerCounts } from './monitoring.ts';
import { expireControllerAttempts } from './ownership-release.ts';
import { controllerGateRowSchema } from './ownership.schema.ts';
import { claimNewParentAction } from './parent-claims.ts';
import { launchParentAction } from './parent-jobs.ts';
import { endReplacedReleaseExecutions } from './release-replaced.ts';
import { resumePendingRecoveries } from './trial-finalize.ts';

const clearExpiredRetries = (retryAfter: Map<string, number>) => {
  for (const [key, time] of retryAfter) {
    if (time <= Date.now()) {
      retryAfter.delete(key);
    }
  }
};

/** Refresh the metrics counts in the background, at most every five seconds. */
const refreshControllerCounts = (loop: ControllerLoop) => {
  const { config, pool, scopes } = loop;
  if (!loop.countJob && Date.now() >= loop.countRetryAt) {
    loop.countJob = Promise.all([
      readControllerCounts(
        pool,
        config.CONTROLLER_ID,
        [...scopes.values()]
          .filter((value) => value.runtimeUnit !== undefined)
          .map((value) => value.scope),
      ),
      readControllerAnalysisWaiting(pool),
    ])
      .then(([value, oldestWaitingSeconds]) => {
        loop.counts = value;
        loop.analysisOldestWaitingSeconds = oldestWaitingSeconds;
        loop.observedAt = Date.now();
        loop.countsHealthy = true;
      })
      .catch(() => {
        loop.countsHealthy = false;
      })
      .finally(() => {
        loop.countRetryAt = Date.now() + 5000;
        loop.countJob = undefined;
      });
  }
};

/** One coordination pass: parent actions, analysis, materialization, recovery, admission. */
const runControllerIteration = async (
  loop: ControllerLoop,
  placementWatch: ReturnType<typeof watchTrialPlacements>,
) => {
  const { config, pool, shutdown, retryAfter, parentJobs } = loop;
  clearExpiredRetries(retryAfter);
  refreshControllerCounts(loop);
  await expireControllerAttempts(pool);
  // Before any work starts: an upgrade strands executions pinned to the replaced release.
  await endReplacedReleaseExecutions(loop);
  const admitting = config.CONTROLLER_ADMISSION_ENABLED === '1';
  const held = await pendingControllerActionRecoveries(
    pool,
    config.CONTROLLER_ID,
    loop.parentRecoveryAfter,
  );
  // Reviews on the same execution don't hold these back: the database refuses report claims
  // while any review action exists and manual saved work is never an automatic review.
  let parent = held.find(
    (action) =>
      ['preparation', 'saved', 'report'].includes(action.phase) &&
      !parentJobs.has('parent:' + action.scope.execution_id) &&
      !retryAfter.has('parent:' + action.scope.execution_id),
  );
  loop.parentRecoveryAfter = held.length === 32 ? held.at(-1)?.scope.execution_id : undefined;
  if (!parent) {
    parent = await claimNewParentAction(loop, admitting);
  }
  if (parent) {
    await launchParentAction(loop, parent, held);
  }
  await startNextAnalysis(loop, admitting);
  for (const item of admitting ? await pendingControllerMaterializations(pool) : []) {
    shutdown.signal.throwIfAborted();
    await materializeControllerExecution(pool, item.org_id, item.execution_id);
  }
  await resumePendingRecoveries(loop);
  await admitTrialAttempts(loop, admitting, placementWatch);
};

/** Hold the controller's advisory lock and run coordination passes until shutdown. */
export const coordinateController = async (loop: ControllerLoop, session: DatabaseSession) => {
  const { config, pool, shutdown, active, control, parentJobs, running, report } = loop;
  const locked = controllerGateRowSchema.parse(
    (
      await session.execute(
        sql`SELECT pg_try_advisory_lock(hashtextextended(${'malm-controller:' + config.CONTROLLER_ID},0)) AS live`,
      )
    ).rows[0],
  );
  if (!locked.live) {
    throw new Error('Another host already owns this execution controller.');
  }
  const placementWatch = watchTrialPlacements(config, shutdown.signal);
  const connectionWatch = (async () => {
    while (running()) {
      await delay(5000, undefined, { signal: shutdown.signal }).catch(() => {});
      if (running()) {
        await session.execute(sql`SELECT 1`);
      }
    }
  })().catch(() => {
    process.exitCode = 1;
    shutdown.abort();
  });
  try {
    await assertRestrictedRole(pool, 'malm_controller');
    console.log(
      JSON.stringify({
        event: 'controller_started',
        controller_id: config.CONTROLLER_ID,
        admission_enabled: config.CONTROLLER_ADMISSION_ENABLED === '1',
      }),
    );
    while (running()) {
      try {
        await runControllerIteration(loop, placementWatch);
      } catch (error) {
        await report(error);
      }
      await delay(1000, undefined, { signal: shutdown.signal }).catch(() => {});
    }
  } finally {
    shutdown.abort();
    await Promise.allSettled([...active.values(), ...control.values(), ...parentJobs.values()]);
    await connectionWatch;
    await placementWatch.closed;
  }
};
