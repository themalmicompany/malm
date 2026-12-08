import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import {
  controllerCaptureInvocationSchema,
  controllerComputeWorkspace,
  controllerScopeSchema,
} from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { optionalControllerFact, readControllerFact, saveControllerFact } from '../state.ts';
import { createComputeResource, ownedComputeUid } from './compute-access.ts';
import { stopComputeRuntime } from './compute-lifecycle.ts';
import { computePodSpec } from './compute-pod.ts';
import {
  claimSchema,
  computeCreatedResourceSchema,
  computeCaptureExecSchema,
  computePlacementIntentSchema,
  computeResourceRequestSchema,
  ownedComputeResourceSchema,
  nodeSchema,
  podSchema,
  volumeSchema,
} from './compute.schema.ts';
import type { ComputeAllocation } from './compute.schema.ts';

type Scope = ReturnType<typeof controllerScopeSchema.parse>;
type Identity = { name: string; namespace: string; intent_id: string };
/** What every capture step needs: where the capture runs and how to talk to Kubernetes. */
type CaptureContext = {
  config: ExecutionControllerConfig;
  allocation: ComputeAllocation;
  identity: Identity;
  journal: string;
  signal: AbortSignal;
};

const kubectlJson = async (config: ExecutionControllerConfig, args: string[]) =>
  parseJson((await controllerKubectl(config, args)).stdout);

const assertCaptureMatchesTrial = (
  config: ExecutionControllerConfig,
  capture: {
    collection: ReturnType<typeof controllerCaptureInvocationSchema.parse>['collection'];
    scope: Scope;
  },
  intent: Awaited<ReturnType<typeof readControllerFact<typeof computePlacementIntentSchema>>>,
) => {
  const { collection, scope } = capture;
  if (
    !collection.compute_workspace ||
    collection.identity.release_hash !== config.CONTROLLER_RUNTIME_SHA256 ||
    !(intent.runtime_group ?? [intent.scope]).some((member) => isDeepStrictEqual(member, scope)) ||
    !isDeepStrictEqual(intent.runtime_group, collection.runtime_group)
  ) {
    throw new Error('Capture differs from the original compute trial and sealed release.');
  }
};

const isPlacedReadyNode = (worker: ReturnType<typeof nodeSchema.parse>, nodeUid: string) =>
  worker.metadata.uid === nodeUid &&
  worker.status.conditions.some(
    (condition) => condition.type === 'Ready' && condition.status === 'True',
  );

const assertRetainedVolume = async (
  config: ExecutionControllerConfig,
  allocation: ComputeAllocation,
) => {
  const { namespace, intent_id, placement } = allocation;
  const [spool, disk, worker] = await Promise.all([
    kubectlJson(config, ['-n', namespace, 'get', 'pvc', allocation.name, '-o', 'json']).then(
      (value) => claimSchema.parse(value),
    ),
    kubectlJson(config, ['get', 'pv', placement.volume_name, '-o', 'json']).then((value) =>
      volumeSchema.parse(value),
    ),
    kubectlJson(config, ['get', 'node', placement.node_name, '-o', 'json']).then((value) =>
      nodeSchema.parse(value),
    ),
  ]);
  const claimMatches =
    ownedComputeUid(spool, { name: allocation.name, namespace, intent_id }) ===
      placement.claim_uid && spool.spec.volumeName === placement.volume_name;
  const volumeMatches =
    disk.metadata.uid === placement.volume_uid &&
    disk.spec.claimRef.uid === placement.claim_uid &&
    disk.spec.claimRef.namespace === namespace &&
    disk.spec.claimRef.name === allocation.name;
  const nodeReady = isPlacedReadyNode(worker, placement.node_uid);
  if (!claimMatches || !volumeMatches || !nodeReady) {
    throw new Error('Capture requires the original retained volume and ready compute node.');
  }
};

const getCapturePod = async ({ config, identity }: CaptureContext) =>
  kubectlJson(config, ['-n', identity.namespace, 'get', 'pod', identity.name, '-o', 'json']);

const resumeRequestedCapturePod = async (
  context: CaptureContext,
  requested: Awaited<ReturnType<typeof readControllerFact<typeof computeResourceRequestSchema>>>,
) => {
  const { identity, journal } = context;
  const current = ownedComputeResourceSchema.parse(await getCapturePod(context));
  const uid = ownedComputeUid(current, identity);
  const receipt = await optionalControllerFact(
    join(journal, 'pod-created.json'),
    computeCreatedResourceSchema,
  );
  const createId = requested.metadata.annotations?.['malm.io/runtime-create'];
  if (
    receipt
      ? !isDeepStrictEqual(receipt, { ...identity, uid })
      : !createId || current.metadata.annotations?.['malm.io/runtime-create'] !== createId
  ) {
    throw new Error('Capture pod differs from its original create request.');
  }
  if (!receipt) {
    await saveControllerFact(join(journal, 'pod-created.json'), { ...identity, uid });
  }
  return uid;
};

const createCapturePod = ({ config, allocation, identity, journal, signal }: CaptureContext) => {
  const { name, namespace, intent_id } = identity;
  return createComputeResource(
    config,
    journal,
    'pod',
    identity,
    {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name,
        namespace,
        labels: { 'malm-runtime': 'capture', 'malm.io/runtime-intent': intent_id },
        ownerReferences: [
          {
            apiVersion: 'v1',
            kind: 'PersistentVolumeClaim',
            name: allocation.name,
            uid: allocation.placement.claim_uid,
          },
        ],
      },
      spec: computePodSpec(
        allocation.name,
        allocation.image,
        allocation.placement.node_name,
        config.CONTROLLER_LOCAL_INSTALL === '1',
      ),
    },
    signal,
  );
};

const mountsWorkspaceClaim = (pod: ReturnType<typeof podSchema.parse>, claimName: string) =>
  pod.spec.containers[0].volumeMounts.some(
    (mount) =>
      mount.mountPath === controllerComputeWorkspace &&
      pod.spec.volumes.some(
        (volume) =>
          volume.name === mount.name && volume.persistentVolumeClaim?.claimName === claimName,
      ),
  );

/** The capture pod is waiting for a node slot; the capture is not failing and the retry is free. */
export class CaptureWaitingError extends Error {}

/** An unscheduled pod waits for a node slot, not failing: the retry costs no capture failure. */
const waitForCapturePod = async ({ config, identity }: CaptureContext) => {
  const { namespace, name } = identity;
  try {
    await controllerKubectl(config, [
      '-n',
      namespace,
      'wait',
      '--for=condition=Ready',
      'pod/' + name,
      '--timeout=20s',
    ]);
  } catch (error) {
    const scheduled = await controllerKubectl(config, [
      '-n',
      namespace,
      'get',
      'pod',
      name,
      '-o',
      'jsonpath={.status.conditions[?(@.type=="PodScheduled")].status}',
    ]);
    // Only an unscheduled pod waits; a scheduled pod that never gets Ready (bad image) is failing.
    if (scheduled.stdout.trim() === 'False') {
      throw new CaptureWaitingError('The capture pod is waiting for a free node slot.', {
        cause: error,
      });
    }
    throw error;
  }
};

const assertCapturePodReady = async (context: CaptureContext, uid: string) => {
  const { allocation, identity } = context;
  await waitForCapturePod(context);
  const pod = podSchema.parse(await getCapturePod(context));
  if (
    ownedComputeUid(pod, identity) !== uid ||
    pod.spec.nodeName !== allocation.placement.node_name ||
    pod.spec.containers[0].image !== allocation.image ||
    pod.spec.serviceAccountName !== 'default' ||
    pod.spec.volumes.length !== 2 ||
    !mountsWorkspaceClaim(pod, allocation.name)
  ) {
    throw new Error('Capture pod changed before execution.');
  }
};

const recordCaptureExec = async (context: CaptureContext, scope: Scope, uid: string) => {
  const { config, allocation, journal } = context;
  const execPath = join(journal, 'exec-requested.json');
  const exec = await optionalControllerFact(execPath, computeCaptureExecSchema);
  const receipt = {
    scope,
    uid,
    placement: allocation.placement,
    artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
  };
  if (!exec) {
    await saveControllerFact(execPath, { exec_id: randomUUID(), ...receipt });
  } else if (!isDeepStrictEqual(exec, { exec_id: exec.exec_id, ...receipt })) {
    throw new Error('Capture retry differs from its original pod and release.');
  }
};

export const prepareComputeCapture = async (
  config: ExecutionControllerConfig,
  request: { allocation: ComputeAllocation; input: object },
  signal: AbortSignal,
) => {
  const { allocation } = request;
  signal.throwIfAborted();
  const invocation = controllerCaptureInvocationSchema.parse(request.input);
  const scope = controllerScopeSchema.strip().parse(invocation.collection.identity);
  const root = join(config.CONTROLLER_STATE_DIRECTORY, 'compute', allocation.name);
  const intent = await readControllerFact(
    join(root, 'placement-intent.json'),
    computePlacementIntentSchema,
  );
  assertCaptureMatchesTrial(config, { collection: invocation.collection, scope }, intent);
  await stopComputeRuntime(config, allocation);
  signal.throwIfAborted();
  await assertRetainedVolume(config, allocation);
  const name = 'capture-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
  const journal = join(root, 'captures', name);
  signal.throwIfAborted();
  await mkdir(journal, { recursive: true, mode: 0o700 });
  const identity = { name, namespace: allocation.namespace, intent_id: allocation.intent_id };
  const context = { config, allocation, identity, journal, signal };
  const requested = await optionalControllerFact(
    join(journal, 'pod-requested.json'),
    computeResourceRequestSchema,
  );
  const uid = requested
    ? await resumeRequestedCapturePod(context, requested)
    : await createCapturePod(context);
  await assertCapturePodReady(context, uid);
  signal.throwIfAborted();
  await recordCaptureExec(context, scope, uid);
  return {
    namespace: allocation.namespace,
    name,
    invocation,
    greeting: 'ready ' + uid + ' ' + config.CONTROLLER_RUNTIME_SHA256,
  };
};
