import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  controllerSavedJudgeInvocationSchema,
  controllerReviewerPlacementSchema,
} from '@malm/eval-contracts';
import { readControllerSavedWork } from '../actions/saved.ts';
import { controllerInClusterTokenPath } from '../control.ts';
import { saveControllerFact } from '../state.ts';
import { runBoundedChild } from '../runtime/child.ts';
import { reclaimTreeFromRuntime } from '../runtime-directory.ts';
import { captureSavedReviewer } from '../reviewers/capture.ts';
import { stopSavedReviewer } from '../reviewers/runtime.ts';
import { savedReviewerOwner } from './reviewer-owner.ts';
import { stageControllerSavedFiles } from './files.ts';
import { savedOutput, type SavedReviewer, type SavedTrialSite } from './context.ts';
import type { SavedInputs, SavedLaunch } from './launch.ts';

/** The offline attempt to adopt or start: at most one may hold a finished checkpoint. */
const recoveryTarget = async (directory: string) => {
  const attempts = await readdir(directory, { withFileTypes: true });
  const previous = attempts.filter(
    (item) => item.isDirectory() && /^recovery-[a-f0-9-]{36}$/u.test(item.name),
  );
  let completed: string | undefined;
  for (const item of previous) {
    // A crashed recovery child may still own this attempt directory.
    await reclaimTreeFromRuntime(join(directory, item.name));
    if (!(await savedOutput(join(directory, item.name)))) {
      continue;
    }
    if (completed) {
      throw new Error('More than one recovered reviewer checkpoint needs inspection.');
    }
    completed = join(directory, item.name);
  }
  if (!completed && previous.length >= 64) {
    throw new Error('Offline reviewer recovery exhausted its retained spool allowance.');
  }
  return completed ?? join(directory, 'recovery-' + randomUUID());
};

/**
 * Stop a reviewer a started trial launched. When it left no output, capture it and point the
 * trial at an offline attempt.
 */
export const inspectLaunchedReviewer = async (site: SavedTrialSite, reviewer: SavedReviewer) => {
  const { run, trial } = site;
  await stopSavedReviewer(
    { config: run.runtime, owner: savedReviewerOwner(run.pool), scope: run.scope },
    { trial: trial.trial_id, reviewer },
  );
  // The stopped reviewer owned this tree; reclaim it before inspecting
  // the output it left behind.
  await reclaimTreeFromRuntime(site.target);
  if (await savedOutput(site.target)) {
    return;
  }
  site.recovery = await captureSavedReviewer(run.runtime, reviewer, site.directory);
  site.target = await recoveryTarget(site.directory);
};

/** Rerun the reviewer offline on a captured reviewer unless its attempt already finished. */
export const rerunOfflineReviewer = async (
  site: SavedTrialSite,
  inputs: SavedInputs,
  launch: SavedLaunch,
) => {
  const { run, recovery, target } = site;
  const { reviewer, model } = launch;
  if (!recovery || !reviewer?.identity || !model) {
    return;
  }
  await reclaimTreeFromRuntime(target);
  if (await savedOutput(target)) {
    return;
  }
  await stageControllerSavedFiles(
    run.pool,
    run.store,
    run.config.S3_BUCKET,
    run.scope,
    target,
    inputs.staged,
    run.signal,
    site.authorization,
  );
  await inputs.observe();
  const { cancelled } = await readControllerSavedWork(
    run.pool,
    run.scope,
    run.action.automatic_trial_id,
  );
  const invocation = controllerSavedJudgeInvocationSchema.parse({
    ...inputs.invocation,
    protocol: 'controller_saved_judge_v1',
    reviewer: launch.agent,
    directory: target,
    placement: controllerReviewerPlacementSchema.parse({
      scope: reviewer.operation.scope,
      context_id: reviewer.operation.context_id,
      intent: reviewer.intent,
      identity: reviewer.identity,
      environment: { ...reviewer.operation.environment, kubeconfig: controllerInClusterTokenPath },
    }),
    python: run.config.CONTROLLER_PYTHON,
    model_base_url: model.base_url,
    model_nonce: model.nonce,
    recovery: { capture: recovery, status: cancelled ? 'cancelled' : 'unknown' },
  });
  await saveControllerFact(join(site.directory, 'recovery-requested-' + randomUUID() + '.json'), {
    directory: target,
    capture: recovery,
    scope: run.scope,
  });
  const result = await runBoundedChild(
    run.runtime,
    {
      unit: site.unit,
      directory: target,
      entry: 'controller-judge.js',
      diskMiB: run.action.resources.disk_mib,
      invocation,
    },
    run.signal,
  );
  await saveControllerFact(join(site.directory, 'recovery-exit-' + randomUUID() + '.json'), result);
  await run.confirm(site.unit);
};
