import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { kubernetesLaunchIntentSchema } from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import type { z } from 'zod';
import { computeNamespace } from '../config.schema.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { saveControllerFact } from '../state.ts';
import {
  computeApiNetworkPolicy,
  createComputeResource,
  ownedComputeUid,
} from './compute-access.ts';
import { controllerRuntimeLocation } from './paths.ts';
import { computePodSpec } from './compute-pod.ts';
import {
  claimSchema,
  computeAllocationSchema,
  nodeSchema,
  podSchema,
  readyNode,
  volumeSchema,
} from './compute.schema.ts';

export const computeName = (
  config: ExecutionControllerConfig,
  scope: ControllerScope,
  group?: ControllerScope[],
) =>
  'runtime-' +
  controllerRuntimeLocation(config.CONTROLLER_STATE_DIRECTORY, scope, group).unit.slice(
    'malm-kube-'.length,
  );

type ExpectedPlacement = {
  name: string;
  namespace: string;
  image: string;
  intent_id: string;
  podUid: string;
  claimUid: string;
};

const computePodDiffers = (
  spec: z.infer<typeof podSchema>['spec'],
  { name, image }: ExpectedPlacement,
) =>
  spec.serviceAccountName !== name ||
  spec.containers[0].image !== image ||
  !spec.containers[0].volumeMounts.some(
    (mount) =>
      mount.mountPath === '/var/lib/malm-runtime' &&
      spec.volumes.some(
        (entry) => entry.name === mount.name && entry.persistentVolumeClaim?.claimName === name,
      ),
  );

const workerNodeDiffers = (worker: z.infer<typeof nodeSchema>, nodeName: string) =>
  worker.metadata.name !== nodeName || !readyNode(worker, nodeName);

const retainedVolumeDiffers = (
  disk: z.infer<typeof volumeSchema>,
  spool: z.infer<typeof claimSchema>,
  { name, namespace, claimUid }: ExpectedPlacement,
) =>
  disk.metadata.name !== spool.spec.volumeName ||
  disk.spec.claimRef.uid !== claimUid ||
  disk.spec.claimRef.name !== name ||
  disk.spec.claimRef.namespace !== namespace;

export const observeComputePlacement = async (
  config: ExecutionControllerConfig,
  expected: ExpectedPlacement,
) => {
  const { name, namespace } = expected;
  const get = async (args: string[]) => parseJson((await controllerKubectl(config, args)).stdout);
  const [rawPod, rawClaim] = await Promise.all([
    get(['-n', namespace, 'get', 'pod', name, '-o', 'json']),
    get(['-n', namespace, 'get', 'pvc', name, '-o', 'json']),
  ]);
  if (
    ownedComputeUid(rawPod, expected) !== expected.podUid ||
    ownedComputeUid(rawClaim, expected) !== expected.claimUid
  ) {
    throw new Error('Compute pod or retained claim UID changed.');
  }
  const runtime = podSchema.safeParse(rawPod);
  const spool = claimSchema.safeParse(rawClaim);
  if (!runtime.success || !spool.success) {
    return null;
  }
  const nodeName = runtime.data.spec.nodeName;
  const [disk, worker] = await Promise.all([
    get(['get', 'pv', spool.data.spec.volumeName, '-o', 'json']).then((value) =>
      volumeSchema.parse(value),
    ),
    get(['get', 'node', nodeName, '-o', 'json']).then((value) => nodeSchema.parse(value)),
  ]);
  const { image } = runtime.data.spec.containers[0];
  if (
    computePodDiffers(runtime.data.spec, expected) ||
    retainedVolumeDiffers(disk, spool.data, expected) ||
    workerNodeDiffers(worker, nodeName)
  ) {
    throw new Error('Compute image, retained volume, or node differs from its intended placement.');
  }
  return computeAllocationSchema.parse({
    name,
    namespace,
    image,
    intent_id: expected.intent_id,
    placement: {
      pod_uid: expected.podUid,
      claim_uid: expected.claimUid,
      volume_uid: disk.metadata.uid,
      volume_name: disk.metadata.name,
      node_name: nodeName,
      node_uid: worker.metadata.uid,
      artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
    },
  });
};

/** Create the claim, then its owned account and API policy, then the pod. */
const createComputeResources = async (
  config: ExecutionControllerConfig,
  journal: string,
  input: {
    identity: { namespace: string; name: string; intent_id: string };
    image: string;
    diskMiB: number;
    signal: AbortSignal;
  },
) => {
  const { identity, image, diskMiB, signal } = input;
  const { namespace, name, intent_id } = identity;
  const metadata = {
    namespace,
    name,
    labels: {
      'malm.io/runtime-intent': intent_id,
      'malm.io/runtime-name': name,
      'malm-runtime': 'compute',
    },
  };
  const create = (
    kind: 'pvc' | 'pod' | 'serviceaccount' | 'networkpolicy',
    body: { metadata: object; [key: string]: unknown },
  ) => createComputeResource(config, journal, kind, identity, body, signal);
  const claimUid = await create('pvc', {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata,
    spec: {
      storageClassName: 'malm-trial-disk',
      accessModes: ['ReadWriteOnce'],
      resources: { requests: { storage: String(diskMiB) + 'Mi' } },
    },
  });
  const ownedMetadata = {
    ...metadata,
    ownerReferences: [{ apiVersion: 'v1', kind: 'PersistentVolumeClaim', name, uid: claimUid }],
  };
  await create('serviceaccount', {
    apiVersion: 'v1',
    kind: 'ServiceAccount',
    metadata: ownedMetadata,
    automountServiceAccountToken: false,
  });
  await create('networkpolicy', await computeApiNetworkPolicy(config, ownedMetadata));
  const podUid = await create('pod', {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata,
    spec: computePodSpec(name, image, undefined, config.CONTROLLER_LOCAL_INSTALL === '1'),
  });
  return { claimUid, podUid };
};

/** Create each resource once and retain the original names after an uncertain response. */
export const placeComputeRuntime = async (
  config: ExecutionControllerConfig,
  input: {
    scope: ControllerScope;
    group?: ControllerScope[];
    image: string;
    diskMiB: number;
    signal: AbortSignal;
    waitForPlacement: (pod: string, signal: AbortSignal) => Promise<void>;
  },
) => {
  const { scope, group, diskMiB, signal, waitForPlacement } = input;
  const image = kubernetesLaunchIntentSchema.shape.image.parse(input.image);
  if (!Number.isSafeInteger(diskMiB) || diskMiB < 1) {
    throw new Error('Compute placement requires a bounded workspace size.');
  }
  const namespace = computeNamespace(config);
  const name = computeName(config, scope, group);
  const intent_id = randomUUID();
  const identity = { namespace, name, intent_id };
  const journal = join(config.CONTROLLER_STATE_DIRECTORY, 'compute', name);
  signal.throwIfAborted();
  await mkdir(journal, { recursive: true, mode: 0o700 });
  await saveControllerFact(join(journal, 'placement-intent.json'), {
    ...identity,
    scope,
    ...(group ? { runtime_group: group } : {}),
    image,
    disk_mib: diskMiB,
    artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
  });
  const { claimUid, podUid } = await createComputeResources(config, journal, {
    identity,
    image,
    diskMiB,
    signal,
  });
  for (;;) {
    signal.throwIfAborted();
    const allocation = await observeComputePlacement(config, {
      ...identity,
      image,
      podUid,
      claimUid,
    });
    if (allocation) {
      await saveControllerFact(join(journal, 'placement.json'), allocation);
      return allocation;
    }
    await waitForPlacement(name, signal);
  }
};
