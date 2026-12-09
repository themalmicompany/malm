import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import { ApiError } from '@malm/contracts';
import {
  controllerReviewerPlacementSchema,
  kubernetesObservationSchema,
  kubernetesStopProofSchema,
  kubernetesReleaseProofSchema,
  kubernetesAbsenceProofSchema,
  kubernetesAbsenceConfirmationSchema,
} from '@malm/eval-contracts';
import type { controllerSavedReviewerSchema, trialPodIdentitySchema } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerNoStartCleanupSchema } from '../config.schema.ts';
import { controllerInClusterTokenPath, kubernetesControl } from '../control.ts';
import type { ReviewerAllocation, ReviewerCall } from './owner.ts';

type Reviewer = z.infer<typeof controllerSavedReviewerSchema>;
type PodIdentity = z.infer<typeof trialPodIdentitySchema>;
/** One trial's saved reviewer. */
type ReviewerTarget = { trial: string; reviewer: Reviewer };
/** A queued trial's planned reviewer, before placement. */
type PlacementTarget = { trial: ReviewerAllocation; reviewer: Reviewer };

/** A place child stops at 120 s, plus margin for the API server request deadline. */
const REVIEWER_PLACEMENT_WINDOW_MS = 180_000;
/** This process cannot prove absence until its own place children could have finished. */
const processStartedAt = Date.now();
/** The latest place or observe attempt for each reviewer context in this process. */
const placementAttempts = new Map<string, number>();

const observeReviewer = async (
  config: ExecutionControllerConfig,
  reviewer: Reviewer,
  request: { operation: 'place' | 'observe'; identity?: PodIdentity },
) => {
  placementAttempts.set(reviewer.operation.context_id, Date.now());
  return kubernetesObservationSchema.parse(
    await kubernetesControl(config, { ...reviewer.operation, ...request }),
  );
};

/** Wait for this process to own the placement request, or for an earlier one to be recorded. */
const requestReviewerPlacement = async (
  { owner, scope }: ReviewerCall,
  { trial, reviewer }: PlacementTarget,
  signal: AbortSignal,
) => {
  if (reviewer.launch_requested || reviewer.stop_proof || reviewer.release_proof) {
    throw new Error('An existing reviewer launch must be recovered, never repeated.');
  }
  let create = false;
  while (!reviewer.placement_requested && !create) {
    signal.throwIfAborted();
    create = await owner.requestPlacement(scope, trial.trial_id);
    if (!create) {
      await delay(1000, undefined, { signal });
    }
  }
  return create;
};

/** Request placement once, or observe the request an earlier attempt already recorded. */
const startReviewerPlacement = async (
  call: ReviewerCall,
  target: PlacementTarget,
  signal: AbortSignal,
) => {
  const { config } = call;
  const { reviewer } = target;
  const create = await requestReviewerPlacement(call, target, signal);
  try {
    return await observeReviewer(config, reviewer, { operation: create ? 'place' : 'observe' });
  } catch {
    return observeReviewer(config, reviewer, { operation: 'observe' });
  }
};

export const placeControllerReviewer = async (
  call: ReviewerCall,
  target: PlacementTarget,
  signal: AbortSignal,
) => {
  const { config, owner, scope } = call;
  const { trial, reviewer } = target;
  let observed = await startReviewerPlacement(call, target, signal);
  for (;;) {
    signal.throwIfAborted();
    if (observed.state === 'absent') {
      throw new Error('Reviewer placement is uncertain; retain its original intent.');
    }
    await owner.recordPod(scope, trial.trial_id, observed.identity);
    // The init container waits for evidence; main readiness would deadlock staging.
    if (observed.identity.node_uid && observed.identity.volume_uid) {
      return controllerReviewerPlacementSchema.parse({
        scope: reviewer.operation.scope,
        context_id: reviewer.operation.context_id,
        intent: reviewer.intent,
        identity: observed.identity,
        environment: {
          ...reviewer.operation.environment,
          kubeconfig: controllerInClusterTokenPath,
        },
      });
    }
    if (['Failed', 'Succeeded', 'Unknown'].includes(observed.phase)) {
      throw new Error('Reviewer placement failed; retain its original identity.');
    }
    await delay(1000, undefined, { signal });
    observed = await observeReviewer(config, reviewer, {
      operation: 'observe',
      identity: observed.identity,
    });
  }
};

export const stopSavedReviewer = async (
  { config, owner, scope }: ReviewerCall,
  { trial, reviewer }: ReviewerTarget,
) => {
  if (!reviewer.identity?.node_uid || !reviewer.identity.volume_uid) {
    throw new Error('Reviewer stop needs its original live-node and volume identity.');
  }
  const stopped = kubernetesStopProofSchema.parse(
    await kubernetesControl(config, {
      ...reviewer.operation,
      operation: 'stop',
      identity: reviewer.identity,
    }),
  );
  await owner.stop(scope, trial, stopped);
};

/** Release only after the saved checkpoint acknowledgement is durable in PostgreSQL. */
export const releaseSavedReviewer = async (call: ReviewerCall, trial: string) => {
  const { config, owner, scope } = call;
  const current = await owner.read(scope, trial);
  const reviewer = current?.reviewer;
  if (!reviewer || reviewer.release_proof || !reviewer.placement_requested) {
    return;
  }
  if (!reviewer.identity || !reviewer.launch_requested || !current.checkpoint) {
    throw new Error('Retain reviewer storage until its original checkpoint is acknowledged.');
  }
  await stopSavedReviewer(call, { trial, reviewer });
  const released = kubernetesReleaseProofSchema.parse(
    await kubernetesControl(config, {
      ...reviewer.operation,
      operation: 'release',
      identity: reviewer.identity,
      acknowledgement_sha256: current.checkpoint.sha256,
    }),
  );
  await owner.release(scope, trial, released);
};

/** Stop the pod and delete its workspace without a checkpoint acknowledgement. */
const discardReviewerPod = async (
  { config, owner, scope }: ReviewerCall,
  { trial, reviewer }: ReviewerTarget,
  identity: PodIdentity,
) => {
  const result = kubernetesReleaseProofSchema.omit({ acknowledgement_sha256: true }).parse({
    ...controllerNoStartCleanupSchema.parse(
      await kubernetesControl(config, {
        ...reviewer.operation,
        operation: 'discard-unstarted',
        identity,
      }),
    ),
    identity,
    observed_at: new Date().toISOString(),
  });
  await owner.release(scope, trial, result);
};

/** A timed-out place child, or one from a lost lease, may still persist a create request. */
const placementMayPersist = (reviewer: Reviewer) => {
  const attempt = placementAttempts.get(reviewer.operation.context_id);
  return (
    Boolean(reviewer.identity?.node_uid) ||
    Date.now() - processStartedAt < REVIEWER_PLACEMENT_WINDOW_MS ||
    (attempt !== undefined && Date.now() - attempt < REVIEWER_PLACEMENT_WINDOW_MS)
  );
};

/** Nothing was placed before the controller restarted, so prove the workspace absent instead. */
const releaseAbsentReviewer = async (
  { owner, scope }: ReviewerCall,
  { trial, reviewer }: ReviewerTarget,
  installed: ExecutionControllerConfig,
) => {
  if (placementMayPersist(reviewer)) {
    throw new Error('Uncertain reviewer creation requires inspection of its original workspace.');
  }
  // Only this read-only probe uses the installed release; pinned releases may predate it.
  const absent = kubernetesAbsenceConfirmationSchema.parse(
    await kubernetesControl(installed, {
      ...reviewer.operation,
      operation: 'confirm-absent',
      identity: reviewer.identity ?? undefined,
    }),
  );
  const proof = kubernetesAbsenceProofSchema.parse({
    placement: 'absent',
    identity: reviewer.identity,
    workspace_absent: absent.workspace_absent,
    observed_at: new Date().toISOString(),
  });
  await owner.release(scope, trial, proof);
  console.log(
    JSON.stringify({
      event: 'controller_reviewer_not_placed',
      code: 'CONTROLLER_REVIEWER_NOT_PLACED',
      execution_id: scope.execution_id,
      trial_id: trial,
      controller_id: scope.controller_id,
    }),
  );
};

/** `installed` is the controller's installed release; read-only cluster probes that pinned releases may predate. */
export const recoverUnstartedReviewer = async (
  call: ReviewerCall,
  target: ReviewerTarget,
  installed: ExecutionControllerConfig,
) => {
  const { config, owner, scope } = call;
  const { trial, reviewer } = target;
  if (reviewer.release_proof || !reviewer.placement_requested) {
    return;
  }
  if (reviewer.launch_requested) {
    await stopSavedReviewer(call, target);
    await owner.uncertain(scope, trial);
    throw new ApiError(
      409,
      'REVIEW_RECOVERY_REQUIRED',
      'Reviewer output is uncertain; retain its original workspace without replay.',
    );
  }
  const observed = kubernetesObservationSchema.parse(
    await kubernetesControl(config, { ...reviewer.operation, operation: 'observe' }),
  );
  if (observed.state === 'absent') {
    await releaseAbsentReviewer(call, target, installed);
    return;
  }
  await owner.recordPod(scope, trial, observed.identity);
  await discardReviewerPod(call, target, observed.identity);
};

/**
 * An exhausted automatic review closes as failed, so its reviewer's output is
 * abandoned: stop the pod and delete its workspace without an acknowledgement.
 */
export const discardExhaustedReviewer = async (
  call: ReviewerCall,
  target: ReviewerTarget,
  installed: ExecutionControllerConfig,
) => {
  const { reviewer } = target;
  if (reviewer.release_proof || !reviewer.placement_requested) {
    return;
  }
  if (!reviewer.launch_requested || !reviewer.identity) {
    await recoverUnstartedReviewer(call, target, installed);
    return;
  }
  if (!reviewer.stop_proof) {
    await stopSavedReviewer(call, target);
  }
  await discardReviewerPod(call, target, reviewer.identity);
};
