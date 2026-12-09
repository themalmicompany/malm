import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { sameJson } from '@malm/contracts';
import { readControllerSavedWork } from '../actions/saved.ts';
import { optionalControllerFact } from '../state.ts';
import { releaseSavedReviewer, recoverUnstartedReviewer } from '../reviewers/runtime.ts';
import { savedReviewerOwner } from './reviewer-owner.ts';
import { controllerSavedIntentSchema, controllerSavedVerifiedSchema } from './saved.schema.ts';
import {
  assertPrivateDirectory,
  closeSavedTrial,
  recordSavedGrade,
  type SavedActionContext,
  type SavedTrialBase,
  type SavedTrialRow,
  type SavedTrialSite,
} from './context.ts';
import { inspectLaunchedReviewer, rerunOfflineReviewer } from './recovery.ts';
import {
  copyAnalysisPlanSecret,
  removeAnalysisPlanSecret,
} from '../../../analysis/controller/plan-secret.ts';
import { savedPlanSecret } from './reviewer-plan.ts';
import { launchQueuedTrial, planSavedLaunch, readSavedInputs, type SavedInputs } from './launch.ts';
import { publishSavedGrade } from './publish.ts';

const releaseReviewer = (run: SavedActionContext, trial: string) =>
  releaseSavedReviewer(
    { config: run.runtime, owner: savedReviewerOwner(run.pool), scope: run.scope },
    trial,
  );

const settleTerminalTrial = async (run: SavedActionContext, trial: SavedTrialRow, unit: string) => {
  if (run.parallel) {
    await run.confirm(unit);
  }
  if (trial.state === 'verified') {
    await releaseReviewer(run, trial.trial_id);
  }
};

const openTrial = async (run: SavedActionContext, trial: SavedTrialRow, unit: string) => {
  const work = await readControllerSavedWork(run.pool, run.scope, run.action.automatic_trial_id);
  const directory = join(run.root, trial.trial_id);
  await mkdir(directory, { mode: 0o750, recursive: true });
  await assertPrivateDirectory(directory, 'Saved trial directory is redirected or writable.');
  return { run, trial, work, unit, directory };
};

/** A verified grade whose commit was interrupted is committed again; nothing is replayed. */
const adoptVerifiedGrade = async (
  base: SavedTrialBase,
  verified: z.infer<typeof controllerSavedVerifiedSchema>,
) => {
  const { run, trial } = base;
  if (
    !sameJson(verified.scope, run.scope) ||
    verified.artifact_sha256 !== run.action.artifact_sha256 ||
    verified.trial_id !== trial.trial_id ||
    verified.unit !== base.unit ||
    verified.grade_id !== trial.grade_id ||
    (run.action.automatic_trial_id && verified.invocation_sha256 !== trial.request_sha256)
  ) {
    throw new Error('Saved grading acknowledgement belongs to another allocation.');
  }
  await run.confirm(base.unit);
  await recordSavedGrade(base, verified.head, verified.invocation_sha256);
  await releaseReviewer(run, trial.trial_id);
};

const readLaunchMarkers = async (base: SavedTrialBase): Promise<SavedTrialSite> => {
  const intent = await optionalControllerFact(
    join(base.directory, 'grade-requested.json'),
    controllerSavedIntentSchema,
  );
  const issued = await optionalControllerFact(
    join(base.directory, 'launch-requested.json'),
    controllerSavedIntentSchema,
  );
  const { run, trial, work } = base;
  return {
    ...base,
    target: join(base.directory, 'runtime'),
    recovery: undefined,
    intent,
    issued,
    authorization:
      !run.action.automatic_trial_id || work.eligible || !intent
        ? { kind: 'fresh', trial: trial.trial_id }
        : {
            kind: 'recovered-original',
            trial: trial.trial_id,
            invocation: intent.invocation_sha256,
          },
  };
};

/** A started trial continues only from matching launch markers. Returns false once it is closed. */
const resumeStartedTrial = async (site: SavedTrialSite) => {
  const { run, trial } = site;
  await run.confirm(site.unit);
  if (trial.reviewer?.launch_requested) {
    await inspectLaunchedReviewer(site, trial.reviewer);
  }
  if (site.intent && site.issued && sameJson(site.intent, site.issued)) {
    return true;
  }
  if (trial.reviewer) {
    await recoverUnstartedReviewer(
      { config: run.runtime, owner: savedReviewerOwner(run.pool), scope: run.scope },
      { trial: trial.trial_id, reviewer: trial.reviewer },
      run.config,
    );
  }
  await closeSavedTrial(run, trial.trial_id, site.work.cancelled);
  return false;
};

/** A queued trial must not have a launch marker yet. Returns false once it is closed. */
const admitQueuedTrial = async (site: SavedTrialSite) => {
  const { run, work } = site;
  if (site.issued) {
    throw new Error('Saved launch history contradicts the database; preserve the original grant.');
  }
  if (!work.cancelled && work.organization_live) {
    return true;
  }
  await run.confirm(site.unit);
  await closeSavedTrial(run, site.trial.trial_id, work.cancelled);
  return false;
};

/** Plan, launch and publish one trial; its reviewer's plan token copy lives only that long. */
const launchWithPlanSecret = async (site: SavedTrialSite, inputs: SavedInputs) => {
  const planSecret = savedPlanSecret(site);
  if (planSecret) {
    await copyAnalysisPlanSecret(planSecret);
  }
  try {
    const launch = await planSavedLaunch(site, inputs);
    if (!launch) {
      return;
    }
    await rerunOfflineReviewer(site, inputs, launch);
    if (await launchQueuedTrial(site, inputs, launch)) {
      await publishSavedGrade(site, inputs, launch.expected);
    }
  } finally {
    // A failed delete must not replace the outcome: the next sweep removes the copy.
    if (planSecret) {
      await removeAnalysisPlanSecret(planSecret).catch(() => undefined);
    }
  }
};

/** Grade (or review) one trial; every step resumes from the durable markers a crash left. */
export const runSavedTrial = async (run: SavedActionContext, trial: SavedTrialRow) => {
  run.signal.throwIfAborted();
  const unit = run.trialUnit(trial.trial_id);
  if (['verified', 'failed', 'cancelled'].includes(trial.state)) {
    await settleTerminalTrial(run, trial, unit);
    return;
  }
  const base = await openTrial(run, trial, unit);
  const verified = await optionalControllerFact(
    join(base.directory, 'grade-verified.json'),
    controllerSavedVerifiedSchema,
  );
  if (verified) {
    await adoptVerifiedGrade(base, verified);
    return;
  }
  const site = await readLaunchMarkers(base);
  const open = await (trial.state === 'queued' ? admitQueuedTrial(site) : resumeStartedTrial(site));
  if (!open) {
    return;
  }
  const inputs = await readSavedInputs(site);
  await launchWithPlanSecret(site, inputs);
};
