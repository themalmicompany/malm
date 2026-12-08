import { chmod, chown, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import { ApiError, canonicalJson, parseJson, sameJson, sha256, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { Database } from '../../../../database/connection.ts';
import {
  controllerTrialCheckpointSchema,
  controllerSavedTrialCheckpointSchema,
  controllerSavedGradeInvocationSchema,
  controllerSavedJudgeInvocationSchema,
  controllerSavedTrialHeadSchema,
  controllerSavedStopSchema,
  controllerSavedIdentity,
  controllerActionClaimSchema,
  savedCheckpointLimits,
  trialForId,
  controllerReviewerPlacementSchema,
} from '@malm/eval-contracts';
import type { controllerExecutionActionSchema } from '@malm/eval-contracts';
import {
  grantControllerReviewerLaunch,
  markControllerReviewerUncertain,
} from '../actions/reviewer.ts';
import {
  readControllerSavedWork,
  grantControllerSavedTransfer,
  recoverControllerSavedTransfer,
  grantControllerSavedGrade,
  commitControllerSavedGrade,
  recoverControllerSavedGrade,
  closeControllerSavedGrade,
  finishControllerSavedAction,
  resumeControllerSavedAction,
} from '../actions/saved.ts';
import { renewControllerAction, markControllerActionUncertain } from '../actions/ownership.ts';
import { renewAutomaticJudge, markAutomaticJudgeUncertain } from '../actions/automatic-judge.ts';
import {
  readControllerSavedMetadata,
  controllerSavedKey,
} from '../../../results/controller-saved.ts';
import { verifyNativeFiles } from '../../../execution-workers/evidence/native/files.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerInClusterTokenPath } from '../control.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { pinnedControllerRuntime } from '../release.ts';
import { isUnrecoverableControllerError, reportControllerError } from '../diagnostics.ts';
import { runBoundedChild } from '../runtime/child.ts';
import { childHostProof } from '../runtime/child-pod.ts';
import { runSavedReviewers } from './parallel.ts';
import { openCaptureFile } from '../capture/files.ts';
import { reclaimTreeFromRuntime } from '../runtime-directory.ts';
import { controllerModelCredential } from '../model.ts';
import { controllerSavedIntentSchema, controllerSavedVerifiedSchema } from './saved.schema.ts';
import {
  controllerSavedStore,
  stageControllerSavedFiles,
  uploadControllerSavedFile,
  type SavedTransferAuthorization,
} from './files.ts';
import {
  planControllerReviewer,
  placeControllerReviewer,
  stopSavedReviewer,
  releaseSavedReviewer,
  captureSavedReviewer,
  recoverUnstartedReviewer,
  discardExhaustedReviewer,
} from '../reviewers/runtime.ts';
import { savedReviewerOwner } from './reviewer-owner.ts';
import {
  stageControllerObservation,
  verifyControllerObservation,
  type ControllerObservationExpectation,
} from '../observation-grading.ts';

/**
 * Without its sealed release nothing can start or release a reviewer, so end the action as
 * failed (or cancelled) instead of retrying forever. A trial that already placed a reviewer
 * stays held: its release needs the runtime.
 */
const settleWithoutRuntime = async (
  config: ExecutionControllerConfig,
  pool: Database,
  action: z.infer<typeof controllerExecutionActionSchema>,
  trialUnit: (trial: string) => string,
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
      scope,
      trial.trial_id,
      work.cancelled ? 'cancelled' : 'failed',
    );
  }
  const stopped = controllerSavedStopSchema.parse({
    protocol: 'controller_saved_stop_v1',
    scope,
    host: await childHostProof(config, controllerSavedIdentity(action).unit, [
      ...new Set(work.trials.map((trial) => trialUnit(trial.trial_id))),
    ]),
  });
  await finishControllerSavedAction(pool, scope, stopped, action.automatic_trial_id);
  return true;
};

const savedTrialUnit =
  (action: z.infer<typeof controllerExecutionActionSchema>) => (trial: string) => {
    const unit = controllerSavedIdentity(action).unit;
    return action.resources.concurrency > 1
      ? unit + '-' + sha256(Buffer.from(trial)).slice(0, 32)
      : unit;
  };

/**
 * Close an automatic review whose attempts ran out as failed, so its execution
 * can report. Its held reviewer is stopped and discarded first: the review is
 * abandoned, so there is no output to keep. Returns false if one is still held.
 */
export const closeExhaustedAutomaticReview = async (
  config: ExecutionControllerConfig,
  pool: Database,
  action: z.infer<typeof controllerExecutionActionSchema>,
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
      await discardExhaustedReviewer(
        runtime,
        savedReviewerOwner(pool),
        action.scope,
        trial,
        reviewer,
        config,
      );
    }
  }
  return settleWithoutRuntime(config, pool, action, savedTrialUnit(action));
};

/** Saved actions preserve task evidence; recovery observes the original output without replay. */
export const runControllerSaved = async (
  config: ExecutionControllerConfig,
  pool: Database,
  store: ObjectStore,
  action: z.infer<typeof controllerExecutionActionSchema>,
  signal: AbortSignal,
  concurrency = action.resources.concurrency,
) => {
  const scope = action.scope;
  const identity = controllerSavedIdentity(action);
  const root = join(config.CONTROLLER_STATE_DIRECTORY, 'saved', identity.id);
  const parentUnit = identity.unit;
  const parallel = action.resources.concurrency > 1;
  const trialUnit = savedTrialUnit(action);
  let pinned: Awaited<ReturnType<typeof pinnedControllerRuntime>>;
  try {
    pinned = await pinnedControllerRuntime(config, action.artifact_sha256);
  } catch (error) {
    if (isUnrecoverableControllerError(error)) {
      await settleWithoutRuntime(config, pool, action, trialUnit);
    }
    throw error;
  }
  const { runtime, manifest: release } = pinned;
  if (!release.files['dist/controller-grade.js']) {
    throw new Error('This saved action requires its original sealed grading runtime.');
  }
  await mkdir(root, { mode: 0o750, recursive: true });
  for (const path of [dirname(root), root]) {
    const info = await lstat(path);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.uid !== 0 ||
      info.gid !== 2000 ||
      info.mode & 0o027
    ) {
      throw new Error('Saved work requires its private installed controller directories.');
    }
  }
  const lifetime = new AbortController();
  const workSignal = AbortSignal.any([signal, lifetime.signal]);
  const heartbeat = (async () => {
    while (!workSignal.aborted) {
      await delay(15000, undefined, { signal: workSignal });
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
  /** Every site proves its child pods stopped and retires orphans a crash left behind. */
  const confirm = (unit: string) => childHostProof(config, unit);
  try {
    const work = await readControllerSavedWork(pool, scope, action.automatic_trial_id);
    const judging = work.judging;
    const childUnits = () => [...new Set(work.trials.map((trial) => trialUnit(trial.trial_id)))];
    const proof = async () =>
      controllerSavedStopSchema.parse({
        protocol: 'controller_saved_stop_v1',
        scope,
        host: await childHostProof(config, parentUnit, childUnits()),
      });
    if (judging && !release.files['dist/controller-judge.js']) {
      throw new Error('Saved judging requires its original sealed reviewer runtime.');
    }
    if (work.controller_action.state === 'finished') {
      return;
    }
    const runTrial = async (trial: (typeof work.trials)[number]) => {
      signal.throwIfAborted();
      const unit = trialUnit(trial.trial_id);
      if (['verified', 'failed', 'cancelled'].includes(trial.state)) {
        if (parallel) {
          await confirm(unit);
        }
        if (trial.state === 'verified') {
          await releaseSavedReviewer(runtime, savedReviewerOwner(pool), scope, trial.trial_id);
        }
        return;
      }
      const work = await readControllerSavedWork(pool, scope, action.automatic_trial_id);
      const directory = join(root, trial.trial_id);
      await mkdir(directory, { mode: 0o750, recursive: true });
      const info = await lstat(directory);
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        info.uid !== 0 ||
        info.gid !== 2000 ||
        info.mode & 0o027
      ) {
        throw new Error('Saved trial directory is redirected or writable.');
      }
      const originalTarget = join(directory, 'runtime');
      let target = originalTarget;
      let recovery: Awaited<ReturnType<typeof captureSavedReviewer>> | undefined;
      const requestedPath = join(directory, 'grade-requested.json');
      const issuedPath = join(directory, 'launch-requested.json');
      const verified = await optionalControllerFact(
        join(directory, 'grade-verified.json'),
        controllerSavedVerifiedSchema,
      );
      if (verified) {
        if (
          !sameJson(verified.scope, scope) ||
          verified.artifact_sha256 !== action.artifact_sha256 ||
          verified.trial_id !== trial.trial_id ||
          verified.unit !== unit ||
          verified.grade_id !== trial.grade_id ||
          (action.automatic_trial_id && verified.invocation_sha256 !== trial.request_sha256)
        ) {
          throw new Error('Saved grading acknowledgement belongs to another allocation.');
        }
        await confirm(unit);
        if (action.automatic_trial_id && !work.eligible) {
          await recoverControllerSavedGrade(pool, scope, verified.head, verified.invocation_sha256);
        } else {
          await commitControllerSavedGrade(pool, scope, verified.head);
        }
        await releaseSavedReviewer(runtime, savedReviewerOwner(pool), scope, trial.trial_id);
        return;
      }
      const intent = await optionalControllerFact(requestedPath, controllerSavedIntentSchema);
      const issued = await optionalControllerFact(issuedPath, controllerSavedIntentSchema);
      const transferAuthorization: SavedTransferAuthorization =
        !action.automatic_trial_id || work.eligible || !intent
          ? { kind: 'fresh', trial: trial.trial_id }
          : {
              kind: 'recovered-original',
              trial: trial.trial_id,
              invocation: intent.invocation_sha256,
            };
      if (trial.state !== 'queued') {
        await confirm(unit);
        if (trial.reviewer?.launch_requested) {
          await stopSavedReviewer(
            runtime,
            savedReviewerOwner(pool),
            scope,
            trial.trial_id,
            trial.reviewer,
          );
          // The stopped reviewer owned this tree; reclaim it before inspecting
          // the output it left behind.
          await reclaimTreeFromRuntime(target);
          const output = await lstat(join(target, 'saved-grading.json')).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') {
                throw error;
              }
              return null;
            },
          );
          if (!output) {
            recovery = await captureSavedReviewer(runtime, trial.reviewer, directory);
            const attempts = await readdir(directory, { withFileTypes: true });
            const previous = attempts.filter(
              (item) => item.isDirectory() && /^recovery-[a-f0-9-]{36}$/u.test(item.name),
            );
            let completed: string | undefined;
            for (const item of previous) {
              // A crashed recovery child may still own this attempt directory.
              await reclaimTreeFromRuntime(join(directory, item.name));
              if (
                await lstat(join(directory, item.name, 'saved-grading.json')).catch(
                  (error: NodeJS.ErrnoException) => {
                    if (error.code === 'ENOENT') {
                      return null;
                    }
                    throw error;
                  },
                )
              ) {
                if (completed) {
                  throw new Error('More than one recovered reviewer checkpoint needs inspection.');
                }
                completed = join(directory, item.name);
              }
            }
            if (!completed && previous.length >= 64) {
              throw new Error('Offline reviewer recovery exhausted its retained spool allowance.');
            }
            target = completed ?? join(directory, 'recovery-' + randomUUID());
          }
        }
        if (!intent || !issued || !sameJson(intent, issued)) {
          if (trial.reviewer) {
            await recoverUnstartedReviewer(
              runtime,
              savedReviewerOwner(pool),
              scope,
              trial.trial_id,
              trial.reviewer,
              config,
            );
          }
          await closeControllerSavedGrade(
            pool,
            scope,
            trial.trial_id,
            work.cancelled ? 'cancelled' : 'failed',
          );
          return;
        }
      } else if (issued) {
        throw new Error(
          'Saved launch history contradicts the database; preserve the original grant.',
        );
      } else if (work.cancelled || !work.organization_live) {
        await confirm(unit);
        await closeControllerSavedGrade(
          pool,
          scope,
          trial.trial_id,
          work.cancelled ? 'cancelled' : 'failed',
        );
        return;
      }
      const transfer = async (bytes: number, operations = 1) => {
        if (work.eligible || !action.automatic_trial_id) {
          await grantControllerSavedTransfer(pool, scope, trial.trial_id, bytes, operations);
          return;
        }
        if (!intent) {
          throw new ApiError(
            409,
            'EXECUTION_OWNERSHIP_STALE',
            'Fresh saved work requires its live owner and lease.',
          );
        }
        await recoverControllerSavedTransfer(
          pool,
          scope,
          trial.trial_id,
          intent.invocation_sha256,
          bytes,
          operations,
        );
      };
      await transfer(trial.native_checkpoint.bytes);
      const source = await readControllerSavedMetadata(
        store,
        config.S3_BUCKET,
        trial.native_checkpoint,
        controllerTrialCheckpointSchema,
        signal,
      );
      let baseline: z.infer<typeof controllerSavedTrialCheckpointSchema> | null = null;
      if (trial.baseline_checkpoint) {
        await transfer(trial.baseline_checkpoint.bytes);
        baseline = await readControllerSavedMetadata(
          store,
          config.S3_BUCKET,
          trial.baseline_checkpoint,
          controllerSavedTrialCheckpointSchema,
          signal,
        );
      }
      const observationAttempt = baseline?.attempt ?? source.attempts[0];
      let observation: ControllerObservationExpectation | null = null;
      let observationStaged = false;
      const ensureObservation = async () => {
        if (observationStaged) {
          return;
        }
        if (!observationAttempt) {
          throw new Error('Saved grading needs its sealed trial attempt.');
        }
        observation = await stageControllerObservation({
          config,
          pool,
          scope,
          work,
          trial,
          attempt: observationAttempt,
          target,
          baseline,
        });
        observationStaged = true;
      };
      const invocation = controllerSavedGradeInvocationSchema.parse({
        protocol: 'controller_saved_grade_v1',
        scope,
        directory: originalTarget,
        source_checkpoint: trial.native_checkpoint,
        source,
        baseline,
        revision: {
          trial_id: trial.trial_id,
          attempt: trial.attempt,
          grade_id: trial.grade_id,
          created_at: trial.created_at,
        },
      });
      const selectedTrial = trialForId(scope.execution_id, work.config, trial.trial_id);
      // The reviewer was resolved once at submission; nothing here recomputes it.
      const agent = selectedTrial && work.review_agents[selectedTrial.coding_agent_index];
      if (judging && !agent) {
        throw new Error('Saved reviewer does not match the frozen trial.');
      }
      const model =
        judging && agent
          ? await controllerModelCredential(
              runtime,
              pool,
              {
                org_id: scope.org_id,
                execution_id: scope.execution_id,
                request_id: scope.request_id,
                controller_id: scope.controller_id,
                controller_epoch: scope.action_revision,
                trial_id: trial.trial_id,
                attempt: trial.attempt,
                purpose: 'judge',
              },
              agent,
              directory,
              trial.state !== 'queued',
            )
          : null;
      const reviewer =
        model && agent
          ? await planControllerReviewer(
              runtime,
              savedReviewerOwner(pool),
              scope,
              { ...trial, context_id: trial.grade_id },
              directory,
              model.network,
              agent.kind,
            ).catch(async (error: unknown) => {
              if (!isUnrecoverableControllerError(error)) {
                throw error;
              }
              // No reviewer pod exists yet, so ending the trial leaves nothing to release.
              await reportControllerError(config, error, scope);
              await confirm(unit);
              const { cancelled } = await readControllerSavedWork(
                pool,
                scope,
                action.automatic_trial_id,
              );
              await closeControllerSavedGrade(
                pool,
                scope,
                trial.trial_id,
                cancelled ? 'cancelled' : 'failed',
              );
              return undefined;
            })
          : null;
      if (reviewer === undefined) {
        return;
      }
      if (judging && (!model || !/^[A-Za-z0-9_-]{43}$/u.test(model.nonce))) {
        throw new Error('The isolated reviewer rehearsal needs its scoped model nonce.');
      }
      const fingerprint =
        reviewer && model
          ? canonicalJson(
              toJsonValue({
                invocation,
                reviewer: { operation: reviewer.operation, intent: reviewer.intent },
                model_nonce_sha256: sha256(Buffer.from(model.nonce)),
                model_base_url: model.base_url,
              }),
            ).hash
          : canonicalJson(toJsonValue(invocation)).hash;
      const expected = controllerSavedIntentSchema.parse({
        scope,
        artifact_sha256: action.artifact_sha256,
        trial_id: trial.trial_id,
        grade_id: trial.grade_id,
        invocation_sha256: fingerprint,
        unit,
      });
      if (
        (intent && !sameJson(intent, expected)) ||
        (issued && !sameJson(issued, expected)) ||
        (trial.request_sha256 && trial.request_sha256 !== expected.invocation_sha256)
      ) {
        throw new Error('Saved grading changed its original input or launch marker.');
      }
      if (recovery && reviewer?.identity && model) {
        await reclaimTreeFromRuntime(target);
        const complete = await lstat(join(target, 'saved-grading.json')).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') {
              return null;
            }
            throw error;
          },
        );
        if (!complete) {
          await stageControllerSavedFiles(
            pool,
            store,
            config.S3_BUCKET,
            scope,
            target,
            baseline?.files ?? source.files,
            signal,
            transferAuthorization,
          );
          await ensureObservation();
          const cancelled = (await readControllerSavedWork(pool, scope, action.automatic_trial_id))
            .cancelled;
          const recoveryInvocation = controllerSavedJudgeInvocationSchema.parse({
            ...invocation,
            protocol: 'controller_saved_judge_v1',
            reviewer: agent,
            directory: target,
            placement: controllerReviewerPlacementSchema.parse({
              scope: reviewer.operation.scope,
              context_id: reviewer.operation.context_id,
              intent: reviewer.intent,
              identity: reviewer.identity,
              environment: {
                ...reviewer.operation.environment,
                kubeconfig: controllerInClusterTokenPath,
              },
            }),
            python: config.CONTROLLER_PYTHON,
            model_base_url: model.base_url,
            model_nonce: model.nonce,
            recovery: { capture: recovery, status: cancelled ? 'cancelled' : 'unknown' },
          });
          await saveControllerFact(
            join(directory, 'recovery-requested-' + randomUUID() + '.json'),
            { directory: target, capture: recovery, scope },
          );
          const result = await runBoundedChild(
            runtime,
            {
              unit,
              directory: target,
              entry: 'controller-judge.js',
              diskMiB: action.resources.disk_mib,
              invocation: recoveryInvocation,
            },
            signal,
          );
          await saveControllerFact(
            join(directory, 'recovery-exit-' + randomUUID() + '.json'),
            result,
          );
          await confirm(unit);
        }
      }
      if (trial.state === 'queued') {
        if (!work.eligible || workSignal.aborted) {
          if (!work.cancelled && work.organization_live) {
            throw new Error('Saved grading stopped before its launch was granted.');
          }
          await closeControllerSavedGrade(
            pool,
            scope,
            trial.trial_id,
            work.cancelled ? 'cancelled' : 'failed',
          );
          return;
        }
        await confirm(unit);
        if (!intent) {
          await stageControllerSavedFiles(
            pool,
            store,
            config.S3_BUCKET,
            scope,
            target,
            baseline?.files ?? source.files,
            workSignal,
            transferAuthorization,
          );
          await saveControllerFact(requestedPath, expected);
        }
        // A resumed attempt may still own the staged tree; the controller reads
        // and writes observation copies inside it.
        await reclaimTreeFromRuntime(target);
        await ensureObservation();
        if (
          !(await grantControllerSavedGrade(
            pool,
            scope,
            trial.trial_id,
            expected.invocation_sha256,
          ))
        ) {
          throw new Error('Saved launch grant is uncertain; inspect the original revision.');
        }
        await saveControllerFact(issuedPath, expected);
        const judgeInvocation =
          reviewer && model
            ? controllerSavedJudgeInvocationSchema.parse({
                ...invocation,
                protocol: 'controller_saved_judge_v1',
                reviewer: agent,
                placement: await placeControllerReviewer(
                  runtime,
                  savedReviewerOwner(pool),
                  scope,
                  { ...trial, context_id: trial.grade_id },
                  reviewer,
                  workSignal,
                ),
                python: config.CONTROLLER_PYTHON,
                model_base_url: model.base_url,
                model_nonce: model.nonce,
              })
            : null;
        if (judgeInvocation) {
          if (!(await grantControllerReviewerLaunch(pool, scope, trial.trial_id))) {
            throw new Error('Reviewer launch was already granted; preserve the original session.');
          }
        }
        const result = await runBoundedChild(
          runtime,
          {
            unit,
            directory: target,
            entry: judgeInvocation ? 'controller-judge.js' : 'controller-grade.js',
            diskMiB: action.resources.disk_mib,
            invocation: judgeInvocation ?? invocation,
            ...(judgeInvocation
              ? {
                  reviewer: {
                    name: judgeInvocation.placement.identity.name,
                    node: judgeInvocation.placement.identity.node_name,
                  },
                }
              : {}),
          },
          workSignal,
        );
        await saveControllerFact(join(directory, `grade-exit-${randomUUID()}.json`), result);
        await confirm(unit);
      }
      await confirm(unit);
      const observedTrial = (
        await readControllerSavedWork(pool, scope, action.automatic_trial_id)
      ).trials.find((item) => item.trial_id === trial.trial_id);
      if (observedTrial?.reviewer?.launch_requested && !observedTrial.reviewer.release_proof) {
        await stopSavedReviewer(
          runtime,
          savedReviewerOwner(pool),
          scope,
          trial.trial_id,
          observedTrial.reviewer,
        );
      }
      const outputPath = join(target, 'saved-grading.json');
      // The grading child has stopped. Reclaim its tree before reading the 0600
      // checkpoint and staging any output files.
      await reclaimTreeFromRuntime(target);
      const output = await lstat(outputPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
          throw error;
        }
        return null;
      });
      if (!output) {
        if (observedTrial?.reviewer?.launch_requested) {
          await markControllerReviewerUncertain(pool, scope, trial.trial_id);
          throw new ApiError(
            409,
            'REVIEW_RECOVERY_REQUIRED',
            'Reviewer output is uncertain; preserve its workspace without replay.',
          );
        }
        if (observedTrial?.reviewer) {
          await recoverUnstartedReviewer(
            runtime,
            savedReviewerOwner(pool),
            scope,
            trial.trial_id,
            observedTrial.reviewer,
            config,
          );
        }
        const observed = await readControllerSavedWork(pool, scope, action.automatic_trial_id);
        await closeControllerSavedGrade(
          pool,
          scope,
          trial.trial_id,
          observed.cancelled ? 'cancelled' : 'failed',
        );
        return;
      }
      if (output.size > savedCheckpointLimits.metadata) {
        throw new Error('Saved checkpoint exceeds its bound.');
      }
      // Remove child write access before the trusted verifier reads any output.
      await chown(target, 0, 0);
      await chmod(target, 0o700);
      const file = await openCaptureFile(target, 'saved-grading.json', output.size);
      let manifest: z.infer<typeof controllerSavedTrialCheckpointSchema>;
      try {
        manifest = controllerSavedTrialCheckpointSchema.parse(
          parseJson(await file.readFile('utf8')),
        );
      } finally {
        await file.close();
      }
      if (
        manifest.action !== (judging ? 'judge' : 'grade') ||
        !sameJson(controllerActionClaimSchema.strip().parse(manifest), scope) ||
        !sameJson(manifest.source, source) ||
        !sameJson(manifest.source_checkpoint, trial.native_checkpoint) ||
        manifest.attempt.grade !== `grades/${trial.trial_id}/${trial.grade_id}.json`
      ) {
        throw new Error('Saved output differs from its original accepted inputs.');
      }
      await ensureObservation();
      verifyControllerObservation(observation, manifest.files);
      const previousFiles = new Set((baseline?.files ?? source.files).map((f) => f.sha256));
      for (const item of manifest.files) {
        if (!previousFiles.has(item.sha256)) {
          await uploadControllerSavedFile(
            pool,
            store,
            config.S3_BUCKET,
            scope,
            target,
            item,
            signal,
            parallel ? sha256(Buffer.from(trial.trial_id)) : undefined,
            transferAuthorization,
          );
        }
      }
      const selected = trialForId(scope.execution_id, work.config, trial.trial_id);
      if (!selected) {
        throw new Error('Saved trial is outside its frozen matrix.');
      }
      const { outcomes } = await verifyNativeFiles(
        controllerSavedStore(
          pool,
          store,
          config.S3_BUCKET,
          scope,
          manifest.files,
          transferAuthorization,
        ),
        config.S3_BUCKET,
        {
          id: scope.execution_id,
          org_id: scope.org_id,
          evaluation_id: scope.evaluation_id,
          config_snapshot: work.config,
          selected_trials: [{ ...selected, attempt: trial.attempt }],
        },
        { ...source, files: manifest.files, attempts: [manifest.attempt] },
        signal,
      );
      const outcome = outcomes[0];
      if (!outcome?.grade_sha256) {
        throw new Error('Saved grading lacks a verified grade.');
      }
      const body = canonicalJson(toJsonValue(manifest));
      const ref = {
        key: controllerSavedKey(scope, trial.trial_id, trial.attempt, body.hash),
        sha256: body.hash,
        bytes: body.bytes.length,
      };
      await transfer(ref.bytes * 2, 2);
      const saved = await store.putJson(
        { bucket: config.S3_BUCKET, key: ref.key },
        parseJson(Buffer.from(body.bytes).toString('utf8')),
        savedCheckpointLimits.metadata,
        signal,
      );
      if (saved.sha256 !== ref.sha256 || saved.bytes !== ref.bytes) {
        throw new Error('Saved checkpoint changed during publication.');
      }
      const head = controllerSavedTrialHeadSchema.parse({
        ...scope,
        protocol: 'controller_saved_trial_head_v1',
        grade_id: trial.grade_id,
        trial_id: trial.trial_id,
        attempt: trial.attempt,
        source_sha256: trial.native_checkpoint.sha256,
        checkpoint: ref,
        grade_sha256: outcome.grade_sha256,
        verdict: outcome.verdict,
        ...(manifest.attempt.judge_state ? { judge_state: manifest.attempt.judge_state } : {}),
      });
      await saveControllerFact(join(directory, 'grade-verified.json'), { ...expected, head });
      if (action.automatic_trial_id && !work.eligible) {
        await recoverControllerSavedGrade(pool, scope, head, expected.invocation_sha256);
      } else {
        await commitControllerSavedGrade(pool, scope, head);
      }
      await releaseSavedReviewer(runtime, savedReviewerOwner(pool), scope, trial.trial_id);
    };
    for (const trial of work.trials) {
      if (trial.state !== 'queued') {
        await runTrial(trial);
      }
    }
    const queued = work.trials.filter((trial) => trial.state === 'queued');
    if (queued.length && work.controller_action.state === 'unknown') {
      await resumeControllerSavedAction(pool, scope, await proof(), action.automatic_trial_id);
    }
    if (!concurrency && queued.length && !work.cancelled && work.organization_live) {
      throw new Error('Saved reviewer admission is waiting for host headroom.');
    }
    if (parallel) {
      await runSavedReviewers(queued, Math.max(1, concurrency), signal, runTrial, async (trial) => {
        await confirm(trialUnit(trial.trial_id));
        const retained = await savedReviewerOwner(pool).read(scope, trial.trial_id);
        if (retained?.reviewer?.launch_requested && !retained.reviewer.release_proof) {
          await markControllerReviewerUncertain(pool, scope, trial.trial_id);
          await stopSavedReviewer(
            runtime,
            savedReviewerOwner(pool),
            scope,
            trial.trial_id,
            retained.reviewer,
          );
        } else if (retained?.reviewer) {
          await recoverUnstartedReviewer(
            runtime,
            savedReviewerOwner(pool),
            scope,
            trial.trial_id,
            retained.reviewer,
            config,
          );
        }
      });
    } else {
      for (const trial of queued) {
        await runTrial(trial);
      }
    }
    const stopped = await proof();
    if (action.automatic_trial_id) {
      await rm(join(root, action.automatic_trial_id), { recursive: true, force: true });
    }
    await finishControllerSavedAction(pool, scope, stopped, action.automatic_trial_id);
  } catch (error) {
    // Lease loss stops original reviewer processes but never authorizes replacement or deletion.
    const markUncertain = () =>
      action.automatic_trial_id
        ? markAutomaticJudgeUncertain(pool, scope, action.automatic_trial_id)
        : markControllerActionUncertain(pool, scope);
    await markUncertain();
    const retained = await readControllerSavedWork(pool, scope, action.automatic_trial_id);
    for (const trial of retained.trials) {
      if (trial.reviewer?.launch_requested && !trial.reviewer.release_proof) {
        await markControllerReviewerUncertain(pool, scope, trial.trial_id);
      }
    }
    for (const unit of new Set(retained.trials.map((trial) => trialUnit(trial.trial_id)))) {
      await confirm(unit);
    }
    for (const trial of retained.trials) {
      if (trial.reviewer?.launch_requested && !trial.reviewer.release_proof) {
        await stopSavedReviewer(
          runtime,
          savedReviewerOwner(pool),
          scope,
          trial.trial_id,
          trial.reviewer,
        );
      } else if (trial.reviewer?.placement_requested && !trial.reviewer.release_proof) {
        // A placed reviewer that was never launched holds no evidence: discard it
        // now instead of leaving it to its staging timeout.
        try {
          await recoverUnstartedReviewer(
            runtime,
            savedReviewerOwner(pool),
            scope,
            trial.trial_id,
            trial.reviewer,
            config,
          );
        } catch (cleanup) {
          // Keep the attempt's own error; the next attempt retries this discard.
          console.error(
            JSON.stringify({
              event: 'controller_reviewer_discard_failed',
              execution_id: scope.execution_id,
              trial_id: trial.trial_id,
              ...(cleanup instanceof ApiError ? { code: cleanup.code } : {}),
            }),
          );
        }
      }
    }
    throw error;
  } finally {
    lifetime.abort();
    await heartbeat;
  }
};
