import { chmod, chown } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { ApiError, canonicalJson, parseJson, sameJson, sha256, toJsonValue } from '@malm/contracts';
import {
  controllerSavedTrialCheckpointSchema,
  controllerSavedTrialHeadSchema,
  controllerActionClaimSchema,
  savedCheckpointLimits,
  trialForId,
} from '@malm/eval-contracts';
import { markControllerReviewerUncertain } from '../actions/reviewer.ts';
import { readControllerSavedWork } from '../actions/saved.ts';
import { controllerSavedKey } from '../../../results/controller-saved.ts';
import { verifyNativeFiles } from '../../../execution-workers/evidence/native/files.ts';
import { saveControllerFact } from '../state.ts';
import { openCaptureFile } from '../capture/files.ts';
import { reclaimTreeFromRuntime } from '../runtime-directory.ts';
import {
  recoverUnstartedReviewer,
  releaseSavedReviewer,
  stopSavedReviewer,
} from '../reviewers/runtime.ts';
import { verifyControllerObservation } from '../observation-grading.ts';
import { savedReviewerOwner } from './reviewer-owner.ts';
import { controllerSavedStore, uploadControllerSavedFile } from './files.ts';
import {
  closeSavedTrial,
  recordSavedGrade,
  savedOutput,
  type SavedReviewer,
  type SavedTrialSite,
} from './context.ts';
import { grantSavedTransfer, type SavedInputs, type SavedLaunch } from './launch.ts';

type SavedManifest = z.infer<typeof controllerSavedTrialCheckpointSchema>;

/** A child that left no output: keep a launched reviewer for recovery, else close the trial. */
const closeSilentTrial = async (site: SavedTrialSite, reviewer: SavedReviewer | undefined) => {
  const { run, trial } = site;
  if (reviewer?.launch_requested) {
    await markControllerReviewerUncertain(run.pool, run.scope, trial.trial_id);
    throw new ApiError(
      409,
      'REVIEW_RECOVERY_REQUIRED',
      'Reviewer output is uncertain; preserve its workspace without replay.',
    );
  }
  if (reviewer) {
    await recoverUnstartedReviewer(
      { config: run.runtime, owner: savedReviewerOwner(run.pool), scope: run.scope },
      { trial: trial.trial_id, reviewer },
      run.config,
    );
  }
  const observed = await readControllerSavedWork(
    run.pool,
    run.scope,
    run.action.automatic_trial_id,
  );
  await closeSavedTrial(run, trial.trial_id, observed.cancelled);
};

/** Stop the trial's reviewer and find its checkpoint; null once a silent trial is closed. */
const collectOutput = async (site: SavedTrialSite) => {
  const { run, trial } = site;
  await run.confirm(site.unit);
  const observedTrial = (
    await readControllerSavedWork(run.pool, run.scope, run.action.automatic_trial_id)
  ).trials.find((item) => item.trial_id === trial.trial_id);
  const reviewer = observedTrial?.reviewer ?? undefined;
  if (reviewer?.launch_requested && !reviewer.release_proof) {
    await stopSavedReviewer(
      { config: run.runtime, owner: savedReviewerOwner(run.pool), scope: run.scope },
      { trial: trial.trial_id, reviewer },
    );
  }
  // The grading child has stopped. Reclaim its tree before reading the 0600
  // checkpoint and staging any output files.
  await reclaimTreeFromRuntime(site.target);
  const output = await savedOutput(site.target);
  if (!output) {
    await closeSilentTrial(site, reviewer);
  }
  return output;
};

const readManifest = async (target: string, size: number): Promise<SavedManifest> => {
  if (size > savedCheckpointLimits.metadata) {
    throw new Error('Saved checkpoint exceeds its bound.');
  }
  // Remove child write access before the trusted verifier reads any output.
  await chown(target, 0, 0);
  await chmod(target, 0o700);
  const file = await openCaptureFile(target, 'saved-grading.json', size);
  try {
    return controllerSavedTrialCheckpointSchema.parse(parseJson(await file.readFile('utf8')));
  } finally {
    await file.close();
  }
};

const checkManifest = (site: SavedTrialSite, inputs: SavedInputs, manifest: SavedManifest) => {
  const { run, trial } = site;
  if (
    manifest.action !== (run.reviewing ? 'judge' : 'grade') ||
    !sameJson(controllerActionClaimSchema.strip().parse(manifest), run.scope) ||
    !sameJson(manifest.source, inputs.source) ||
    !sameJson(manifest.source_checkpoint, trial.native_checkpoint) ||
    manifest.attempt.grade !== `grades/${trial.trial_id}/${trial.grade_id}.json`
  ) {
    throw new Error('Saved output differs from its original accepted inputs.');
  }
};

/** Upload the files the child added; the trial already holds the rest. */
const uploadNewFiles = async (
  site: SavedTrialSite,
  inputs: SavedInputs,
  manifest: SavedManifest,
) => {
  const { run, trial } = site;
  const previousFiles = new Set(inputs.staged.map((f) => f.sha256));
  for (const item of manifest.files) {
    if (!previousFiles.has(item.sha256)) {
      await uploadControllerSavedFile(
        run.pool,
        run.store,
        run.config.S3_BUCKET,
        run.scope,
        site.target,
        item,
        run.signal,
        run.parallel ? sha256(Buffer.from(trial.trial_id)) : undefined,
        site.authorization,
      );
    }
  }
};

const verifyGrade = async (site: SavedTrialSite, inputs: SavedInputs, manifest: SavedManifest) => {
  const { run, trial, work } = site;
  const selected = trialForId(run.scope.execution_id, work.config, trial.trial_id);
  if (!selected) {
    throw new Error('Saved trial is outside its frozen matrix.');
  }
  const { outcomes } = await verifyNativeFiles({
    store: controllerSavedStore(
      run.pool,
      run.store,
      run.config.S3_BUCKET,
      run.scope,
      manifest.files,
      site.authorization,
    ),
    bucket: run.config.S3_BUCKET,
    row: {
      id: run.scope.execution_id,
      org_id: run.scope.org_id,
      evaluation_id: run.scope.evaluation_id,
      config_snapshot: work.config,
      selected_trials: [{ ...selected, attempt: trial.attempt }],
    },
    manifest: { ...inputs.source, files: manifest.files, attempts: [manifest.attempt] },
    signal: run.signal,
  });
  const outcome = outcomes[0];
  if (!outcome?.grade_sha256) {
    throw new Error('Saved grading lacks a verified grade.');
  }
  return { grade_sha256: outcome.grade_sha256, verdict: outcome.verdict };
};

const publishCheckpoint = async (site: SavedTrialSite, manifest: SavedManifest) => {
  const { run, trial } = site;
  const body = canonicalJson(toJsonValue(manifest));
  const ref = {
    key: controllerSavedKey(run.scope, trial.trial_id, trial.attempt, body.hash),
    sha256: body.hash,
    bytes: body.bytes.length,
  };
  await grantSavedTransfer(site, ref.bytes * 2, 2);
  const saved = await run.store.putJson(
    { bucket: run.config.S3_BUCKET, key: ref.key },
    parseJson(Buffer.from(body.bytes).toString('utf8')),
    savedCheckpointLimits.metadata,
    run.signal,
  );
  if (saved.sha256 !== ref.sha256 || saved.bytes !== ref.bytes) {
    throw new Error('Saved checkpoint changed during publication.');
  }
  return ref;
};

/**
 * Verify the stopped child's checkpoint against its sealed inputs, publish its new evidence and
 * checkpoint, then record the verified grade before committing it.
 */
export const publishSavedGrade = async (
  site: SavedTrialSite,
  inputs: SavedInputs,
  expected: SavedLaunch['expected'],
) => {
  const { run, trial } = site;
  const output = await collectOutput(site);
  if (!output) {
    return;
  }
  const manifest = await readManifest(site.target, output.size);
  checkManifest(site, inputs, manifest);
  verifyControllerObservation(await inputs.observe(), manifest.files);
  await uploadNewFiles(site, inputs, manifest);
  const outcome = await verifyGrade(site, inputs, manifest);
  const checkpoint = await publishCheckpoint(site, manifest);
  const head = controllerSavedTrialHeadSchema.parse({
    ...run.scope,
    protocol: 'controller_saved_trial_head_v1',
    grade_id: trial.grade_id,
    trial_id: trial.trial_id,
    attempt: trial.attempt,
    source_sha256: trial.native_checkpoint.sha256,
    checkpoint,
    grade_sha256: outcome.grade_sha256,
    verdict: outcome.verdict,
    ...(manifest.attempt.judge_state ? { judge_state: manifest.attempt.judge_state } : {}),
  });
  await saveControllerFact(join(site.directory, 'grade-verified.json'), { ...expected, head });
  await recordSavedGrade(site, head, expected.invocation_sha256);
  await releaseSavedReviewer(
    { config: run.runtime, owner: savedReviewerOwner(run.pool), scope: run.scope },
    trial.trial_id,
  );
};
