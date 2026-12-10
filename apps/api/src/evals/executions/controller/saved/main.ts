import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256 } from '@malm/contracts';
import { controllerSavedStopSchema, controllerSavedIdentity } from '@malm/eval-contracts';
import type { Database } from '../../../../database/connection.ts';
import {
  readControllerSavedWork,
  finishControllerSavedAction,
  releaseRetainedAutomaticReview,
  resumeControllerSavedAction,
} from '../actions/saved.ts';
import { closeControllerSavedGrade } from '../actions/saved-grade.ts';
import { renewControllerAction } from '../actions/ownership.ts';
import { renewAutomaticJudge } from '../actions/automatic-judge.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { pinnedControllerRuntime } from '../release.ts';
import { isUnrecoverableControllerError } from '../diagnostics.ts';
import { childHostProof, childRetained } from '../runtime/child-pod.ts';
import { runSavedReviewers } from './parallel.ts';
import { discardExhaustedReviewer } from '../reviewers/runtime.ts';
import { savedReviewerOwner } from './reviewer-owner.ts';
import {
  assertPrivateDirectory,
  type SavedAction,
  type SavedHost,
  type SavedActionContext,
  type SavedWork,
} from './context.ts';
import { runSavedTrial } from './trial.ts';
import { settleFailedAction, settleFailedSlot } from './failure.ts';

const savedTrialUnit = (action: SavedAction) => (trial: string) => {
  const unit = controllerSavedIdentity(action).unit;
  return action.resources.concurrency > 1
    ? unit + '-' + sha256(Buffer.from(trial)).slice(0, 32)
    : unit;
};

/** Prove the parent unit and every trial unit of `work` stopped. */
const savedStopProof = async (
  config: ExecutionControllerConfig,
  action: SavedAction,
  work: SavedWork,
) => {
  const trialUnit = savedTrialUnit(action);
  return controllerSavedStopSchema.parse({
    protocol: 'controller_saved_stop_v1',
    scope: action.scope,
    host: await childHostProof(config, controllerSavedIdentity(action).unit, [
      ...new Set(work.trials.map((trial) => trialUnit(trial.trial_id))),
    ]),
  });
};

/**
 * Without its sealed release nothing can start or release a reviewer, so end the action as
 * failed (or cancelled) instead of retrying forever. A trial that already placed a reviewer
 * stays held: its release needs the runtime.
 */
const settleWithoutRuntime = async (
  config: ExecutionControllerConfig,
  pool: Database,
  action: SavedAction,
) => {
  const scope = action.scope;
  const work = await readControllerSavedWork(pool, scope, action.automatic_trial_id);
  if (
    work.trials.some(
      (trial) => trial.reviewer?.placement_requested && !trial.reviewer.release_proof,
    )
  ) {
    return false;
  }
  for (const trial of work.trials) {
    await closeControllerSavedGrade(
      pool,
      { scope, trial: trial.trial_id },
      work.cancelled ? 'cancelled' : 'failed',
    );
  }
  const stopped = await savedStopProof(config, action, work);
  await finishControllerSavedAction(pool, { scope, trial: action.automatic_trial_id }, stopped);
  return true;
};

/**
 * Close an automatic review whose attempts ran out as failed, so its execution
 * can report. Each held reviewer's grade is closed first, then the reviewer is stopped and
 * discarded: the review is abandoned, so there is no output to keep. Returns false if one is
 * still held.
 */
export const closeExhaustedAutomaticReview = async (
  config: ExecutionControllerConfig,
  pool: Database,
  action: SavedAction,
) => {
  const work = await readControllerSavedWork(pool, action.scope, action.automatic_trial_id);
  const held = work.trials.flatMap((trial) =>
    trial.reviewer?.placement_requested && !trial.reviewer.release_proof
      ? [{ trial: trial.trial_id, reviewer: trial.reviewer }]
      : [],
  );
  if (held.length) {
    const { runtime } = await pinnedControllerRuntime(config, action.artifact_sha256);
    for (const { trial, reviewer } of held) {
      // A launched reviewer's output may be discarded only once its grade is closed.
      await closeControllerSavedGrade(
        pool,
        { scope: action.scope, trial },
        work.cancelled ? 'cancelled' : 'failed',
      );
      await discardExhaustedReviewer(
        { config: runtime, owner: savedReviewerOwner(pool), scope: action.scope },
        { trial, reviewer },
        config,
      );
    }
  }
  const unit = savedTrialUnit(action);
  const retained = await Promise.all(
    work.trials.map((trial) => childRetained(config, unit(trial.trial_id))),
  );
  if (retained.includes(true)) {
    // Its child holds unproven output for the operator: close the grade, keep the pod.
    for (const trial of work.trials) {
      await closeControllerSavedGrade(
        pool,
        { scope: action.scope, trial: trial.trial_id },
        work.cancelled ? 'cancelled' : 'failed',
      );
    }
    await releaseRetainedAutomaticReview(pool, {
      scope: action.scope,
      trial: action.automatic_trial_id,
    });
    return true;
  }
  return settleWithoutRuntime(config, pool, action);
};

/** Pin the sealed release; a release that is gone for good settles the action first. */
const pinSavedRuntime = async (host: SavedHost, action: SavedAction) => {
  try {
    return await pinnedControllerRuntime(host.config, action.artifact_sha256);
  } catch (error) {
    if (isUnrecoverableControllerError(error)) {
      await settleWithoutRuntime(host.config, host.pool, action);
    }
    throw error;
  }
};

/** Renew the lease every 15 s; a lost or failed renewal aborts the work signal. */
const keepLease = (run: Omit<SavedActionContext, 'reviewing'>, lifetime: AbortController) =>
  (async () => {
    const { pool, scope, action } = run;
    while (!run.workSignal.aborted) {
      await delay(15000, undefined, { signal: run.workSignal });
      const renewed = action.automatic_trial_id
        ? await renewAutomaticJudge(pool, scope, action.automatic_trial_id)
        : await renewControllerAction(pool, scope);
      if (!renewed) {
        lifetime.abort();
      }
    }
  })().catch(() => {
    lifetime.abort();
  });

/** Resume an unknown action before queued work runs; wait while the host has no headroom. */
const admitQueued = async (run: SavedActionContext, work: SavedWork, concurrency: number) => {
  const queued = work.trials.filter((trial) => trial.state === 'queued');
  if (queued.length && work.controller_action.state === 'unknown') {
    const proof = await savedStopProof(run.config, run.action, work);
    await resumeControllerSavedAction(
      run.pool,
      { scope: run.scope, trial: run.action.automatic_trial_id },
      proof,
    );
  }
  if (!concurrency && queued.length && !work.cancelled && work.organization_live) {
    throw new Error('Saved reviewer admission is waiting for host headroom.');
  }
  return queued;
};

/** Settle started trials first, then run queued ones and finish the action. */
const runSavedTrials = async (run: SavedActionContext, work: SavedWork, concurrency: number) => {
  const runTrial = (trial: SavedWork['trials'][number]) => runSavedTrial(run, trial);
  for (const trial of work.trials) {
    if (trial.state !== 'queued') {
      await runTrial(trial);
    }
  }
  const queued = await admitQueued(run, work, concurrency);
  if (run.parallel) {
    await runSavedReviewers(queued, Math.max(1, concurrency), run.signal, runTrial, (trial) =>
      settleFailedSlot(run, trial),
    );
  } else {
    for (const trial of queued) {
      await runTrial(trial);
    }
  }
  const stopped = await savedStopProof(run.config, run.action, work);
  if (run.action.automatic_trial_id) {
    await rm(join(run.root, run.action.automatic_trial_id), { recursive: true, force: true });
  }
  await finishControllerSavedAction(
    run.pool,
    { scope: run.scope, trial: run.action.automatic_trial_id },
    stopped,
  );
};

/** Saved actions preserve task evidence; recovery observes the original output without replay. */
export const runControllerSaved = async (
  host: SavedHost,
  action: SavedAction,
  control: { signal: AbortSignal; concurrency?: number },
) => {
  const { runtime, manifest: release } = await pinSavedRuntime(host, action);
  if (!release.files['dist/controller-grade.js']) {
    throw new Error('This saved action requires its original sealed grading runtime.');
  }
  const root = join(
    host.config.CONTROLLER_STATE_DIRECTORY,
    'saved',
    controllerSavedIdentity(action).id,
  );
  await mkdir(root, { mode: 0o750, recursive: true });
  for (const path of [dirname(root), root]) {
    await assertPrivateDirectory(
      path,
      'Saved work requires its private installed controller directories.',
    );
  }
  const lifetime = new AbortController();
  const run = {
    ...host,
    action,
    scope: action.scope,
    runtime,
    root,
    parallel: action.resources.concurrency > 1,
    signal: control.signal,
    workSignal: AbortSignal.any([control.signal, lifetime.signal]),
    trialUnit: savedTrialUnit(action),
    confirm: (unit: string) => childHostProof(host.config, unit),
  };
  const heartbeat = keepLease(run, lifetime);
  try {
    const work = await readControllerSavedWork(host.pool, action.scope, action.automatic_trial_id);
    if (work.judging && !release.files['dist/controller-judge.js']) {
      throw new Error('Saved judging requires its original sealed reviewer runtime.');
    }
    if (work.controller_action.state === 'finished') {
      return;
    }
    const concurrency = control.concurrency ?? action.resources.concurrency;
    await runSavedTrials({ ...run, reviewing: work.judging }, work, concurrency);
  } catch (error) {
    await settleFailedAction(run);
    throw error;
  } finally {
    lifetime.abort();
    await heartbeat;
  }
};
