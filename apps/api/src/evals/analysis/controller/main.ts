import { setTimeout as delay } from 'node:timers/promises';
import {
  renewAnalysis,
  finishAnalysis,
  analysisOrganizationLive,
  analysisExecutionCancelled,
  readyAnalysisBlocked,
  analysisReadyCancelledMessage,
} from '../controller.ts';
import { runAnalyst } from './launch.ts';
import { prepareAnalysis, type PreparedAnalysis } from './prepare.ts';
import {
  openAnalysisJob,
  currentAnalysis,
  type AnalysisRequest,
  type AnalysisJob,
  type ObservedAnalysis,
} from './job.ts';
import { publishAnalysis, releaseUnstartedAnalysis, settleAnalysisFailure } from './settle.ts';
import { childHostProof } from '../../executions/controller/runtime/child-pod.ts';
import { releaseSavedReviewer } from '../../executions/controller/reviewers/runtime.ts';

/** Renew the claim; stop the work when the row is cancelled or its organization is gone. */
const keepAnalysisAlive = (job: AnalysisJob) =>
  (async () => {
    while (!job.heartbeatSignal.aborted) {
      await delay(10000, undefined, { signal: job.heartbeatSignal });
      const renewed = await renewAnalysis(job.pool, job.scope);
      if (
        !job.workSignal.aborted &&
        (renewed.cancel_requested_at || !(await analysisOrganizationLive(job.pool, job.scope)))
      ) {
        job.lifetime.abort();
      }
    }
  })().catch(() => {
    job.lifetime.abort();
  });

/** Settle a row that needs no work: its output is published or it was cancelled before launch. */
const settledBeforeStart = async (job: AnalysisJob, observed: ObservedAnalysis) => {
  if (observed.output) {
    if (observed.reviewer && observed.anchor) {
      await releaseSavedReviewer(
        { config: job.runtime, owner: job.owner, scope: job.scope },
        observed.anchor.trial_id,
      );
    }
    return true;
  }
  if (observed.cancel_requested_at && !observed.reviewer?.launch_requested) {
    await releaseUnstartedAnalysis(job, observed, {
      status: 'cancelled',
      message: 'Analysis cancelled before model launch.',
    });
    return true;
  }
  return false;
};

/** A ready-source analysis is cancelled with its execution unless its analyst already launched. */
const readyAnalysisCancelled = async (job: AnalysisJob, { observed }: PreparedAnalysis) => {
  if (
    'kind' in observed.source &&
    readyAnalysisBlocked(
      observed.source,
      observed.reviewer?.launch_requested === true,
      await analysisExecutionCancelled(job.pool, job.scope),
    )
  ) {
    await finishAnalysis(job.pool, job.scope, {
      status: 'cancelled',
      released: true,
      message: analysisReadyCancelledMessage,
    });
    return true;
  }
  return false;
};

const driveAnalysis = async (job: AnalysisJob) => {
  const observed = await currentAnalysis(job);
  if (await settledBeforeStart(job, observed)) {
    return;
  }
  await childHostProof(job.config, job.unit);
  // A shutdown before the analyst launches must not prepare or start a model session. Leave the
  // claimed row for the next controller instead of settling it.
  if (job.shutdown.aborted && !observed.reviewer?.launch_requested) {
    return;
  }
  const prepared = await prepareAnalysis(job, observed);
  if (await readyAnalysisCancelled(job, prepared)) {
    return;
  }
  await publishAnalysis(job, prepared, await runAnalyst(job, prepared));
};

/** Analysis owns its queue, nonce and output; source execution heads and grades are read-only. */
export const runControllerAnalysis = async (request: AnalysisRequest) => {
  const job = await openAnalysisJob(request);
  const heartbeat = keepAnalysisAlive(job);
  try {
    await driveAnalysis(job);
  } catch (error) {
    await settleAnalysisFailure(job, error);
    throw error;
  } finally {
    job.lifetime.abort();
    job.heartbeatLifetime.abort();
    await heartbeat;
  }
};
