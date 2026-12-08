import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { chmod, chown, readFile, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import { ApiError, canonicalJson, parseJson, toJsonValue, sha256 } from '@malm/contracts';
import {
  controllerReviewerPlacementSchema,
  kubernetesObservationSchema,
  kubernetesPodPlanSchema,
  kubernetesReviewerResources,
  runtimeImagesSchema,
  kubernetesStopProofSchema,
  kubernetesReleaseProofSchema,
  kubernetesAbsenceProofSchema,
  kubernetesAbsenceConfirmationSchema,
  controllerReviewerCaptureSchema,
  runtimeRegistryReference,
  trialLaunchIntentSchema,
} from '@malm/eval-contracts';
import type {
  controllerActionClaimSchema,
  controllerSavedReviewerSchema,
  EvalAgent,
  KubernetesEnvironment,
} from '@malm/eval-contracts';
import { ControllerOperationError } from '../diagnostics.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import {
  computeNamespace,
  controllerNoStartCleanupSchema,
  rehearsalModelFixture,
} from '../config.schema.ts';
import {
  controllerKubernetesKubeconfig,
  controllerInClusterTokenPath,
  kubernetesControl,
} from '../control.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { openCaptureFile } from '../capture/files.ts';
import { controllerReviewerPlanSchema } from '../saved/saved.schema.ts';
import type { ReviewerOwner, ReviewerAllocation } from './owner.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Trial = ReviewerAllocation;
type Reviewer = z.infer<typeof controllerSavedReviewerSchema>;

/** A place child stops at 120 s, plus margin for the API server request deadline. */
const REVIEWER_PLACEMENT_WINDOW_MS = 180_000;
/** This process cannot prove absence until its own place children could have finished. */
const processStartedAt = Date.now();
/** The latest place or observe attempt for each reviewer context in this process. */
const placementAttempts = new Map<string, number>();

/** Freeze the original plan before any placement; recovery never manufactures another pod. */
export const planControllerReviewer = async (
  config: ExecutionControllerConfig,
  owner: ReviewerOwner,
  scope: Scope,
  trial: Trial,
  directory: string,
  network: Pick<KubernetesEnvironment, 'model_gateway' | 'model_ca'>,
  codingAgent: EvalAgent['kind'],
) => {
  if (trial.reviewer) {
    return trial.reviewer;
  }
  if (trial.state !== 'queued') {
    throw new Error('Saved judging requires its pinned reviewer image and original allocation.');
  }
  const path = join(directory, 'reviewer-plan.json');
  let planned = await optionalControllerFact(path, controllerReviewerPlanSchema);
  if (!planned) {
    let image = config.CONTROLLER_REHEARSAL === '1' ? config.CONTROLLER_REVIEWER_IMAGE : undefined;
    if (!image && config.CONTROLLER_REGISTRY_ENDPOINT) {
      const catalog = runtimeImagesSchema.parse(
        parseJson(
          await readFile(
            join(
              config.CONTROLLER_RUNTIME_DIRECTORY,
              'dist/eval-runtime/preparation/runtime/runtime-images.json',
            ),
            'utf8',
          ),
        ),
      );
      const [reviewer, ...other] = catalog.images.filter(
        (entry) => entry.kind === 'judge' && entry.installations[0]?.startsWith(codingAgent + '@'),
      );
      if (reviewer && !other.length) {
        const registry = new URL(config.CONTROLLER_REGISTRY_ENDPOINT).host;
        image = runtimeRegistryReference(registry, reviewer.image_id);
      }
    }
    if (!image) {
      throw new ControllerOperationError(
        'CONTROLLER_REVIEWER_IMAGE_MISSING',
        `The sealed release must provide one registry reviewer image for ${codingAgent}.`,
      );
    }
    const operation = {
      protocol: 'controller_kubernetes_v1' as const,
      operation: 'place' as const,
      directory: join(directory, 'control'),
      context_id: trial.context_id,
      scope: {
        org_id: scope.org_id,
        execution_id: scope.execution_id,
        request_id: scope.request_id,
        controller_id: scope.controller_id,
        controller_epoch: scope.action_revision,
        trial_id: trial.trial_id,
        attempt: trial.attempt,
      },
      intent_id: randomUUID(),
      environment: {
        kubeconfig: controllerKubernetesKubeconfig(config),
        namespace: computeNamespace(config),
        purpose: 'reviewer' as const,
        controller_managed: true,
        image,
        disk_mib: 1024,
        resources: kubernetesReviewerResources,
        allow_fixture: rehearsalModelFixture(config),
        apparmor: config.CONTROLLER_TRIAL_APPARMOR,
        ...network,
      },
    };
    const pod = kubernetesPodPlanSchema.parse(
      await kubernetesControl(config, { ...operation, operation: 'plan' }),
    );
    planned = {
      operation,
      intent: trialLaunchIntentSchema.parse({
        protocol: 'kubernetes_attempt_v1',
        intent_id: operation.intent_id,
        pod_name: 'trial-' + trial.context_id.replaceAll('-', ''),
        namespace: operation.environment.namespace,
        image: operation.environment.image,
        artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
        pod_spec_sha256: canonicalJson(toJsonValue(pod)).hash,
        created_at: new Date().toISOString(),
      }),
    };
    await saveControllerFact(path, planned);
  }
  return owner.pin(scope, trial.trial_id, {
    protocol: 'controller_saved_reviewer_v1',
    ...planned,
    identity: null,
    placement_requested: false,
    launch_requested: false,
    stop_proof: null,
    release_proof: null,
  });
};

export const placeControllerReviewer = async (
  config: ExecutionControllerConfig,
  owner: ReviewerOwner,
  scope: Scope,
  trial: Trial,
  reviewer: Reviewer,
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
  let observed;
  try {
    placementAttempts.set(reviewer.operation.context_id, Date.now());
    observed = kubernetesObservationSchema.parse(
      await kubernetesControl(config, {
        ...reviewer.operation,
        operation: create ? 'place' : 'observe',
      }),
    );
  } catch {
    placementAttempts.set(reviewer.operation.context_id, Date.now());
    observed = kubernetesObservationSchema.parse(
      await kubernetesControl(config, { ...reviewer.operation, operation: 'observe' }),
    );
  }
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
    placementAttempts.set(reviewer.operation.context_id, Date.now());
    observed = kubernetesObservationSchema.parse(
      await kubernetesControl(config, {
        ...reviewer.operation,
        operation: 'observe',
        identity: observed.identity,
      }),
    );
  }
};

export const stopSavedReviewer = async (
  config: ExecutionControllerConfig,
  owner: ReviewerOwner,
  scope: Scope,
  trial: string,
  reviewer: Reviewer,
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
export const releaseSavedReviewer = async (
  config: ExecutionControllerConfig,
  owner: ReviewerOwner,
  scope: Scope,
  trial: string,
) => {
  const current = await owner.read(scope, trial);
  const reviewer = current?.reviewer;
  if (!reviewer || reviewer.release_proof || !reviewer.placement_requested) {
    return;
  }
  if (!reviewer.identity || !reviewer.launch_requested || !current.checkpoint) {
    throw new Error('Retain reviewer storage until its original checkpoint is acknowledged.');
  }
  await stopSavedReviewer(config, owner, scope, trial, reviewer);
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

/** `installed` is the controller's installed release; read-only cluster probes that pinned releases may predate. */
export const recoverUnstartedReviewer = async (
  config: ExecutionControllerConfig,
  owner: ReviewerOwner,
  scope: Scope,
  trial: string,
  reviewer: Reviewer,
  installed: ExecutionControllerConfig,
) => {
  if (reviewer.release_proof || !reviewer.placement_requested) {
    return;
  }
  if (reviewer.launch_requested) {
    await stopSavedReviewer(config, owner, scope, trial, reviewer);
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
    // A timed-out place child, or one from a lost lease, may still persist a create request.
    const attempt = placementAttempts.get(reviewer.operation.context_id);
    if (
      reviewer.identity?.node_uid ||
      Date.now() - processStartedAt < REVIEWER_PLACEMENT_WINDOW_MS ||
      (attempt !== undefined && Date.now() - attempt < REVIEWER_PLACEMENT_WINDOW_MS)
    ) {
      throw new Error('Uncertain reviewer creation requires inspection of its original workspace.');
    }
    // Nothing was placed before the controller restarted, so prove the workspace absent instead.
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
    return;
  }
  await owner.recordPod(scope, trial, observed.identity);
  const result = kubernetesReleaseProofSchema.omit({ acknowledgement_sha256: true }).parse({
    ...controllerNoStartCleanupSchema.parse(
      await kubernetesControl(config, {
        ...reviewer.operation,
        operation: 'discard-unstarted',
        identity: observed.identity,
      }),
    ),
    identity: observed.identity,
    observed_at: new Date().toISOString(),
  });
  await owner.release(scope, trial, result);
};

/**
 * An exhausted automatic review closes as failed, so its reviewer's output is
 * abandoned: stop the pod and delete its workspace without an acknowledgement.
 */
export const discardExhaustedReviewer = async (
  config: ExecutionControllerConfig,
  owner: ReviewerOwner,
  scope: Scope,
  trial: string,
  reviewer: Reviewer,
  installed: ExecutionControllerConfig,
) => {
  if (reviewer.release_proof || !reviewer.placement_requested) {
    return;
  }
  if (!reviewer.launch_requested || !reviewer.identity) {
    await recoverUnstartedReviewer(config, owner, scope, trial, reviewer, installed);
    return;
  }
  const result = kubernetesReleaseProofSchema.omit({ acknowledgement_sha256: true }).parse({
    ...controllerNoStartCleanupSchema.parse(
      await kubernetesControl(config, {
        ...reviewer.operation,
        operation: 'discard-unstarted',
        identity: reviewer.identity,
      }),
    ),
    identity: reviewer.identity,
    observed_at: new Date().toISOString(),
  });
  await owner.release(scope, trial, result);
};

/** A read-only reader can be retried; the original model execution is never restarted. */
export const captureSavedReviewer = async (
  config: ExecutionControllerConfig,
  reviewer: Reviewer,
  directory: string,
) => {
  const path = join(directory, 'reviewer-captured.json');
  let capture = await optionalControllerFact(path, controllerReviewerCaptureSchema);
  if (!capture) {
    capture = controllerReviewerCaptureSchema.parse(
      await kubernetesControl(config, {
        ...reviewer.operation,
        operation: 'capture-reviewer',
        identity: reviewer.identity ?? undefined,
      }),
    );
  }
  if (
    !reviewer.identity ||
    canonicalJson(toJsonValue(capture.identity)).hash !==
      canonicalJson(toJsonValue(reviewer.identity)).hash ||
    capture.directory !== join(reviewer.operation.directory, 'reviewer-capture') ||
    capture.files.reduce((total, file) => total + file.bytes, 0) > 32 * 1024 ** 2
  ) {
    throw new Error('Reviewer capture differs from its original stopped disk.');
  }
  for (const item of capture.files) {
    const file = await openCaptureFile(capture.directory, item.path, item.bytes);
    try {
      if (sha256(await file.readFile()) !== item.sha256) {
        throw new Error('Retained reviewer capture bytes changed.');
      }
    } finally {
      await file.close();
    }
  }
  const seal = async (root: string) => {
    for (const item of await readdir(root, { withFileTypes: true })) {
      const file = join(root, item.name);
      if (item.isDirectory()) {
        await seal(file);
      } else if (!item.isFile()) {
        throw new Error('Reviewer capture contains a redirected path.');
      } else {
        await chown(file, 0, 2000);
        await chmod(file, 0o440);
      }
    }
    await chown(root, 0, 2000);
    await chmod(root, 0o550);
  };
  await seal(capture.directory);
  await chown(dirname(capture.directory), 0, 2000);
  await chmod(dirname(capture.directory), 0o750);
  await saveControllerFact(path, capture);
  return capture;
};
