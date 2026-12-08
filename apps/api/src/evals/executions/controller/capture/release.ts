import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import type { Database } from '../../../../database/connection.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import { trialCaptureStaging } from './verify.ts';
import { kubernetesReleaseProofSchema } from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { readAcknowledgedTrialCapture, releaseCapturedTrial } from './plans.ts';
import { controllerLaunchFactSchema, controllerRequestedFactSchema } from '../config.schema.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerAttemptDirectory } from '../runtime.ts';
import { readControllerFact, optionalControllerFact, saveControllerFact } from '../state.ts';
import { kubernetesControl } from '../control.ts';
import { readTrialReleaseReceipt, acknowledgeTrialReleaseReceipt } from './receipts.ts';
import { controllerReleaseReceiptSchema } from './capture.schema.ts';
import { releaseSettledComputeGroup } from '../runtime/compute-lifecycle.ts';
import { observeAfterRelease } from '../observation-lifecycle.ts';
import { retainedControllerRuntime } from '../release.ts';
import { computeName } from '../runtime/compute-placement.ts';
import { computeAllocationSchema } from '../runtime/compute.schema.ts';

type CommittedRelease = NonNullable<Awaited<ReturnType<typeof readTrialReleaseReceipt>>>;
type ControllerRelease = { pool: Database; store: ObjectStore; scope: ControllerScope };

const retainDiskRelease = async (root: string, released: CommittedRelease) => {
  const disk = await optionalControllerFact(
    join(root, 'disk-released.json'),
    kubernetesReleaseProofSchema,
  );
  if (!disk) {
    await saveControllerFact(join(root, 'disk-released.json'), released.proof);
    return;
  }
  if (
    disk.acknowledgement_sha256 !== released.proof.acknowledgement_sha256 ||
    canonicalJson(toJsonValue(disk.identity)).hash !==
      canonicalJson(toJsonValue(released.proof.identity)).hash
  ) {
    throw new Error('Retained disk release differs from its committed identity.');
  }
};

const retainReleaseReceipt = async (
  root: string,
  scope: ControllerScope,
  released: CommittedRelease,
) => {
  const previous = await optionalControllerFact(
    join(root, 'capture-released.json'),
    controllerReleaseReceiptSchema,
  );
  if (!previous) {
    await saveControllerFact(join(root, 'capture-released.json'), {
      scope,
      proof: released.proof,
      status: released.status,
    });
    return;
  }
  if (
    canonicalJson(toJsonValue(previous.scope)).hash !== canonicalJson(toJsonValue(scope)).hash ||
    canonicalJson(toJsonValue(previous.proof)).hash !==
      canonicalJson(toJsonValue(released.proof)).hash
  ) {
    throw new Error('Retained release receipt differs from its committed proof.');
  }
};

const releaseRuntimeComputeGroup = async (
  config: ExecutionControllerConfig,
  { pool, scope }: ControllerRelease,
  root: string,
) => {
  const runtime = await optionalControllerFact(
    join(root, 'runtime-requested.json'),
    controllerRequestedFactSchema,
  );
  if (!runtime?.compute_name) {
    return;
  }
  if (runtime.compute_name !== computeName(config, scope, runtime.runtime_group)) {
    throw new Error('Release differs from its original compute scope.');
  }
  const allocation = await readControllerFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', runtime.compute_name, 'placement.json'),
    computeAllocationSchema,
  );
  await releaseSettledComputeGroup(
    await retainedControllerRuntime(config, root),
    pool,
    allocation,
    runtime.runtime_group ?? [scope],
  );
};

const deleteCaptureStaging = async (
  config: ExecutionControllerConfig,
  store: ObjectStore,
  capture: CommittedRelease['capture'],
) => {
  if (!capture.release_receipt_pending || config.CONTROLLER_TRIAL_STAGING_CLEANUP !== '1') {
    return;
  }
  if (capture.active || !capture.manifest || !capture.sha256) {
    throw new Error('Staging cleanup requires a closed, acknowledged capture.');
  }
  for (const file of capture.completed) {
    await store.deleteStaging({
      bucket: config.S3_BUCKET,
      key: trialCaptureStaging(capture.manifest, capture.sha256, file.index, file.transfer_id),
    });
  }
};

/** Rebuild only the acknowledgement of an already committed release. */
export const resumeControllerRelease = async (
  config: ExecutionControllerConfig,
  release: ControllerRelease,
  signal: AbortSignal = new AbortController().signal,
) => {
  const { pool, store, scope } = release;
  const released = await readTrialReleaseReceipt(pool, scope);
  if (!released) {
    return null;
  }
  const root = controllerAttemptDirectory(config, scope);
  await mkdir(root, { recursive: true, mode: 0o750 });
  await retainDiskRelease(root, released);
  await retainReleaseReceipt(root, scope, released);
  await releaseRuntimeComputeGroup(config, release, root);
  const { capture } = released;
  await deleteCaptureStaging(config, store, capture);
  // The judge is enqueued only by the acknowledgement below; a declaring trial
  // settles its final observation first, after the committed whole-pod stop.
  if (capture.release_receipt_pending) {
    await observeAfterRelease(config, pool, scope, released, root, signal);
  }
  await acknowledgeTrialReleaseReceipt(pool, scope);
  if (released.capture.release_receipt_pending) {
    released.capture.release_receipt_pending = false;
  }
  return { capture: released.capture, status: released.status };
};

const releaseWorkspaceDisk = async (
  config: ExecutionControllerConfig,
  pool: Database,
  scope: ControllerScope,
) => {
  const root = controllerAttemptDirectory(config, scope);
  // This fresh transaction, not a local upload reply, is the deletion authority.
  const acknowledged = await readAcknowledgedTrialCapture(pool, scope);
  const launch = await readControllerFact(
    join(root, 'launch-intent.json'),
    controllerLaunchFactSchema,
  );
  if (
    canonicalJson(toJsonValue(launch.scope)).hash !== canonicalJson(toJsonValue(scope)).hash ||
    !acknowledged.capture.sha256
  ) {
    throw new Error('Workspace release lacks its original capture authority.');
  }
  const proof = kubernetesReleaseProofSchema.parse(
    await kubernetesControl(config, {
      ...launch.operation,
      operation: 'release',
      identity: acknowledged.identity,
      acknowledgement_sha256: acknowledged.capture.sha256,
    }),
  );
  const previous = await optionalControllerFact(
    join(root, 'disk-released.json'),
    kubernetesReleaseProofSchema,
  );
  if (!previous) {
    await saveControllerFact(join(root, 'disk-released.json'), proof);
  } else if (
    previous.acknowledgement_sha256 !== proof.acknowledgement_sha256 ||
    canonicalJson(toJsonValue(previous.identity)).hash !==
      canonicalJson(toJsonValue(proof.identity)).hash
  ) {
    throw new Error('Workspace release identity changed.');
  }
  return proof;
};

export const releaseControllerCapture = async (
  config: ExecutionControllerConfig,
  release: ControllerRelease,
  signal: AbortSignal = new AbortController().signal,
) => {
  const { pool, scope } = release;
  const proof = await releaseWorkspaceDisk(config, pool, scope);
  try {
    await releaseCapturedTrial(pool, scope, proof);
  } catch (error) {
    const released = await resumeControllerRelease(config, release, signal);
    if (!released) {
      throw error;
    }
    return released;
  }
  const released = await resumeControllerRelease(config, release, signal);
  if (!released) {
    throw new Error('Release acknowledgement was not committed.');
  }
  return released;
};
