import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { parseJson } from '@malm/contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { saveControllerFact } from '../state.ts';
import { createComputeResource } from './compute-access.ts';
import { ChildPodError } from './child-access.ts';
import type { PreparationPodBudget } from './preparation-pod-manifests.ts';
import { preparationPodTarget } from './child-pod-names.ts';
import type { PreparationPod } from './child-pod-names.ts';
import { readyPodPlacement, verifyChildNodePids } from './child-pod-placement.ts';
import { discardChildPod } from './child-retire.ts';
import { preparationPodManifest } from './preparation-pod-manifests.ts';
import {
  preparationPodIntentSchema,
  preparationPodObservationSchema,
  preparationPodPlacementSchema,
} from './preparation-pod.schema.ts';
import { preparePreparationBuilder, releasePreparationBuilder } from './preparation-builder-pod.ts';

type PreparationPodRequest = PreparationPodBudget & { unit: string; directory: string };

type PreparationPodExpectation = {
  name: string;
  namespace: string;
  uid: string;
  intent: string;
  image: string;
  serviceAccountName: string;
  preparationId: string;
};

type PreparationPodObservation = ReturnType<typeof preparationPodObservationSchema.parse>;

const preparationPodMetadataChanged = (
  parsed: PreparationPodObservation,
  expected: PreparationPodExpectation,
) =>
  parsed.metadata.name !== expected.name ||
  parsed.metadata.namespace !== expected.namespace ||
  parsed.metadata.uid !== expected.uid ||
  parsed.metadata.labels['malm.io/runtime-intent'] !== expected.intent ||
  parsed.metadata.labels['malm.io/runtime-name'] !== expected.name ||
  parsed.metadata.labels['malm.io/preparation-id'] !== expected.preparationId ||
  Boolean(parsed.metadata.deletionTimestamp);

const preparationPodSpecChanged = (
  parsed: PreparationPodObservation,
  expected: PreparationPodExpectation,
) => {
  const container = parsed.spec.containers[0];
  return (
    parsed.spec.serviceAccountName !== expected.serviceAccountName ||
    container?.name !== 'runtime' ||
    container.image !== expected.image ||
    !container.volumeMounts.some(
      (mount) => mount.name === 'coordinator-token' && mount.readOnly === true,
    )
  );
};

const preparationPodHoldsCredential = (parsed: PreparationPodObservation) => {
  const projected = parsed.spec.volumes.filter(
    (volume): volume is { projected: { sources: unknown[] } } =>
      typeof volume === 'object' &&
      volume !== null &&
      'projected' in volume &&
      typeof volume.projected === 'object' &&
      volume.projected !== null &&
      'sources' in volume.projected,
  );
  return (
    projected.length !== 1 ||
    projected[0]?.projected.sources.length !== 1 ||
    parsed.spec.volumes.some(
      (volume) =>
        typeof volume === 'object' &&
        volume !== null &&
        ('secret' in volume || 'csi' in volume || 'persistentVolumeClaim' in volume),
    )
  );
};

const assertPreparationPod = (pod: unknown, expected: PreparationPodExpectation) => {
  const parsed = preparationPodObservationSchema.parse(pod);
  if (
    preparationPodMetadataChanged(parsed, expected) ||
    preparationPodSpecChanged(parsed, expected) ||
    preparationPodHoldsCredential(parsed)
  ) {
    throw new ChildPodError(
      'PREPARATION_POD_IDENTITY_CHANGED',
      'Preparation coordinator pod differs from its original identity or holds a credential mount.',
    );
  }
  return parsed;
};

const observePreparationPlacement = async (
  config: ExecutionControllerConfig,
  expected: PreparationPodExpectation & { journal: string; signal: AbortSignal },
) => {
  const deadline = Date.now() + 120000;
  for (;;) {
    expected.signal.throwIfAborted();
    const response = await controllerKubectl(config, [
      '-n',
      expected.namespace,
      'get',
      'pod',
      expected.name,
      '-o',
      'json',
    ]);
    const pod = assertPreparationPod(parseJson(response.stdout), expected);
    const placement = await readyPodPlacement(config, pod);
    if (placement) {
      return placement;
    }
    if (Date.now() >= deadline) {
      throw new ChildPodError(
        'PREPARATION_POD_PLACEMENT_UNCONFIRMED',
        'Preparation coordinator placement is unconfirmed; the pod never received its invocation.',
        expected.journal,
        'inspect the preparation namespace, child node pool and pod events, then retry; the unverified pod is deleted by UID.',
      );
    }
    await delay(1000, undefined, { signal: expected.signal });
  }
};

type PreparationPodTarget = ReturnType<typeof preparationPodTarget<PreparationPodRequest>> & {
  intent_id: string;
  signal: AbortSignal;
};

/** Create the builder, then the coordinator, and wait for the coordinator's placement. */
const placePreparationPods = async (
  config: ExecutionControllerConfig,
  target: PreparationPodTarget,
) => {
  const { request, image, unit, namespace, serviceAccountName, name, journal } = target;
  const { identification, intent_id, signal } = target;
  const { cpuMillis, memoryMiB } = request;
  // Split the disk grant in whole MiB when both pods can get at least 1 MiB.
  const coordinatorDiskMiB = request.diskMiB === 1 ? 0.5 : Math.floor(request.diskMiB / 2);
  await preparePreparationBuilder(config, {
    unit,
    preparationId: identification,
    intentId: intent_id,
    cpuMillis,
    memoryMiB,
    diskMiB: request.diskMiB - coordinatorDiskMiB,
    signal,
  });
  const uid = await createComputeResource(
    config,
    journal,
    'pod',
    { namespace, name, intent_id },
    preparationPodManifest({
      image,
      namespace,
      name,
      intent: intent_id,
      serviceAccountName,
      directory: request.directory,
      cpuMillis,
      memoryMiB,
      diskMiB: coordinatorDiskMiB,
      registryHost: target.registryHost,
      preparationId: identification,
    }),
    signal,
  );
  const placement = await observePreparationPlacement(config, {
    name,
    namespace,
    uid,
    intent: intent_id,
    image,
    serviceAccountName,
    preparationId: identification,
    journal,
    signal,
  });
  return { uid, ...placement };
};

/** Prove the coordinator's node pid policy, then journal and return its placement. */
const recordPreparationPlacement = async (
  config: ExecutionControllerConfig,
  target: PreparationPodTarget,
  placement: { uid: string; node_name: string; node_uid: string },
): Promise<PreparationPod> => {
  const { unit, namespace, name, intent_id, journal } = target;
  const { uid } = placement;
  await verifyChildNodePids(config, {
    node: { name: placement.node_name, uid: placement.node_uid },
    journal,
    expected: 128,
  });
  await saveControllerFact(
    join(journal, 'placement.json'),
    preparationPodPlacementSchema.parse({
      protocol: 'controller_preparation_pod_v1',
      unit,
      namespace,
      name,
      uid,
      node_name: placement.node_name,
      node_uid: placement.node_uid,
      pod_pids_limit: 128,
      intent_id,
      artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
    }),
  );
  return {
    unit,
    entry: 'controller-prepare.js' as const,
    namespace,
    name,
    uid,
    node_name: placement.node_name,
    node_uid: placement.node_uid,
    pod_pids_limit: 128 as const,
    intent_id,
    journal,
    directory: target.request.directory,
  };
};

const cleanupPreparationPods = async (
  config: ExecutionControllerConfig,
  target: PreparationPodTarget,
  error: unknown,
) => {
  try {
    await releasePreparationBuilder(config, target.unit);
    await discardChildPod(config, {
      journal: target.journal,
      namespace: target.namespace,
      name: target.name,
    });
  } catch (cleanup) {
    throw new ChildPodError(
      'CHILD_POD_CLEANUP_UNCONFIRMED',
      (error instanceof Error ? error.message : 'Preparation pod creation failed.') +
        ' Cleanup also failed: ' +
        (cleanup instanceof Error ? cleanup.message : 'unknown error.'),
      target.journal,
    );
  }
};

/** Create the builder before the coordinator. */
export const preparePreparationPod = async (
  config: ExecutionControllerConfig,
  input: PreparationPodRequest,
  signal: AbortSignal,
) => {
  const names = preparationPodTarget(config, input);
  const { unit, namespace, serviceAccountName, name, image, journal } = names;
  signal.throwIfAborted();
  await mkdir(journal, { recursive: true, mode: 0o700 });
  const intent_id = randomUUID();
  await saveControllerFact(
    join(journal, 'intent.json'),
    preparationPodIntentSchema.parse({
      protocol: 'controller_preparation_pod_v1',
      unit,
      entry: 'controller-prepare.js',
      namespace,
      name,
      intent_id,
      image,
      disk_mib: input.diskMiB,
      artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
      service_account_name: serviceAccountName,
    }),
  );
  const target = { ...names, intent_id, signal };
  try {
    const placement = await placePreparationPods(config, target);
    return await recordPreparationPlacement(config, target, placement);
  } catch (error) {
    await cleanupPreparationPods(config, target, error);
    throw error;
  }
};
