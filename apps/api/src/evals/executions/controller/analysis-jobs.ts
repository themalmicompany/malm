import {
  analysisControllerScope,
  analysisReaderInstalled,
  claimAnalysis,
  pendingAnalyses,
  refuseUnsupportedReadyAnalysis,
} from '../../analysis/controller.ts';
import { drainControllerAnalysis } from '../../analysis/controller/drain.ts';
import { runControllerAnalysis } from '../../analysis/controller/main.ts';
import type { ControllerLoop } from './loop-state.ts';
import { controllerHasHeadroom } from './runtime/capacity.ts';

/** Claim one pending analysis and start its job; false when it is busy, backing off or taken. */
const claimAndStartAnalysis = async (
  loop: ControllerLoop,
  pending: Awaited<ReturnType<typeof pendingAnalyses>>[number],
  admitting: boolean,
) => {
  const { config, pool, store, shutdown, parentActions, parentJobs, retryAfter, report } = loop;
  const key = 'analysis:' + pending.id;
  if (parentJobs.has(key) || retryAfter.has(key) || (pending.status === 'queued' && !admitting)) {
    return false;
  }
  const claimed = await claimAnalysis(
    pool,
    pending,
    config.CONTROLLER_ID,
    config.CONTROLLER_RUNTIME_SHA256,
  );
  if (!claimed) {
    return false;
  }
  const scope = analysisControllerScope(claimed, config.CONTROLLER_ID);
  parentActions.set(key, {
    scope,
    phase: 'analysis',
    resources: {
      concurrency: 1,
      cpu_millis: 2500,
      memory_mib: 2816,
      disk_mib: 2048,
      pids: 256,
      timeout_seconds: 0,
    },
  });
  // The drain covers an analyst launched before or during this controller; the
  // shutdown signal separately refuses any placement or launch after SIGTERM.
  const drain = drainControllerAnalysis(shutdown.signal);
  const job = runControllerAnalysis({
    config,
    pool,
    store,
    row: claimed,
    signal: drain.signal,
    shutdown: shutdown.signal,
  })
    .catch((error: unknown) => report(error, scope))
    .finally(() => {
      drain.dispose();
      parentJobs.delete(key);
      parentActions.delete(key);
      retryAfter.set(key, Date.now() + 10000);
    });
  parentJobs.set(key, job);
  return true;
};

/** Start at most one analysis when the runtime ships the analyst and the host has headroom. */
export const startNextAnalysis = async (loop: ControllerLoop, admitting: boolean) => {
  const { config, pool, runtimeManifest, scopes, parentActions } = loop;
  if (
    runtimeManifest.files['dist/controller-analysis.js'] &&
    (await controllerHasHeadroom(config, pool, {
      scopes: scopes.values(),
      admission: false,
      actions: parentActions.values(),
    }))
  ) {
    for (const pending of await pendingAnalyses(pool, config.CONTROLLER_ID)) {
      if (
        pending.status === 'queued' &&
        'kind' in pending.source &&
        !analysisReaderInstalled(runtimeManifest, 'ready')
      ) {
        // Settle once without a lease or grant; never let an incapable reader claim it.
        await refuseUnsupportedReadyAnalysis(pool, pending);
        continue;
      }
      if (await claimAndStartAnalysis(loop, pending, admitting)) {
        break;
      }
    }
  }
};
