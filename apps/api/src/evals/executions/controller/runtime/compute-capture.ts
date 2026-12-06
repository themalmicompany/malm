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

export const prepareComputeCapture = async (
  config: ExecutionControllerConfig,
  allocation: ComputeAllocation,
  input: object,
  signal: AbortSignal,
) => {
  signal.throwIfAborted();
  const invocation = controllerCaptureInvocationSchema.parse(input);
  const { collection } = invocation;
  const scope = controllerScopeSchema.strip().parse(collection.identity);
  const root = join(config.CONTROLLER_STATE_DIRECTORY, 'compute', allocation.name);
  const intent = await readControllerFact(
    join(root, 'placement-intent.json'),
    computePlacementIntentSchema,
  );
  if (
    !collection.compute_workspace ||
    collection.identity.release_hash !== config.CONTROLLER_RUNTIME_SHA256 ||
    !(intent.runtime_group ?? [intent.scope]).some((member) => isDeepStrictEqual(member, scope)) ||
    !isDeepStrictEqual(intent.runtime_group, collection.runtime_group)
  ) {
    throw new Error('Capture differs from the original compute trial and sealed release.');
  }
  await stopComputeRuntime(config, allocation);
  signal.throwIfAborted();
  const { namespace, image, intent_id, placement } = allocation;
  const get = async (args: string[]) => parseJson((await controllerKubectl(config, args)).stdout);
  const [spool, disk, worker] = await Promise.all([
    get(['-n', namespace, 'get', 'pvc', allocation.name, '-o', 'json']).then((value) =>
      claimSchema.parse(value),
    ),
    get(['get', 'pv', placement.volume_name, '-o', 'json']).then((value) =>
      volumeSchema.parse(value),
    ),
    get(['get', 'node', placement.node_name, '-o', 'json']).then((value) =>
      nodeSchema.parse(value),
    ),
  ]);
  if (
    ownedComputeUid(spool, { name: allocation.name, namespace, intent_id }) !==
      placement.claim_uid ||
    spool.spec.volumeName !== placement.volume_name ||
    disk.metadata.uid !== placement.volume_uid ||
    disk.spec.claimRef.uid !== placement.claim_uid ||
    disk.spec.claimRef.namespace !== namespace ||
    disk.spec.claimRef.name !== allocation.name ||
    worker.metadata.uid !== placement.node_uid ||
    !worker.status.conditions.some(
      (condition) => condition.type === 'Ready' && condition.status === 'True',
    )
  ) {
    throw new Error('Capture requires the original retained volume and ready compute node.');
  }
  const name = 'capture-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
  const journal = join(root, 'captures', name);
  signal.throwIfAborted();
  await mkdir(journal, { recursive: true, mode: 0o700 });
  const identity = { name, namespace, intent_id };
  const requested = await optionalControllerFact(
    join(journal, 'pod-requested.json'),
    computeResourceRequestSchema,
  );
  let uid: string;
  if (requested) {
    const current = ownedComputeResourceSchema.parse(
      await get(['-n', namespace, 'get', 'pod', name, '-o', 'json']),
    );
    uid = ownedComputeUid(current, identity);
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
  } else {
    uid = await createComputeResource(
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
              uid: placement.claim_uid,
            },
          ],
        },
        spec: computePodSpec(
          allocation.name,
          image,
          placement.node_name,
          config.CONTROLLER_LOCAL_INSTALL === '1',
        ),
      },
      signal,
    );
  }
  await controllerKubectl(config, [
    '-n',
    namespace,
    'wait',
    '--for=condition=Ready',
    'pod/' + name,
    '--timeout=20s',
  ]);
  const pod = podSchema.parse(await get(['-n', namespace, 'get', 'pod', name, '-o', 'json']));
  if (
    ownedComputeUid(pod, identity) !== uid ||
    pod.spec.nodeName !== placement.node_name ||
    pod.spec.containers[0].image !== image ||
    pod.spec.serviceAccountName !== 'default' ||
    pod.spec.volumes.length !== 2 ||
    !pod.spec.containers[0].volumeMounts.some(
      (mount) =>
        mount.mountPath === controllerComputeWorkspace &&
        pod.spec.volumes.some(
          (volume) =>
            volume.name === mount.name &&
            volume.persistentVolumeClaim?.claimName === allocation.name,
        ),
    )
  ) {
    throw new Error('Capture pod changed before execution.');
  }
  signal.throwIfAborted();
  const execPath = join(journal, 'exec-requested.json');
  const exec = await optionalControllerFact(execPath, computeCaptureExecSchema);
  const receipt = {
    scope,
    uid,
    placement,
    artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
  };
  if (exec) {
    if (!isDeepStrictEqual(exec, { exec_id: exec.exec_id, ...receipt })) {
      throw new Error('Capture retry differs from its original pod and release.');
    }
  } else {
    await saveControllerFact(execPath, { exec_id: randomUUID(), ...receipt });
  }
  return {
    namespace,
    name,
    invocation,
    greeting: 'ready ' + uid + ' ' + config.CONTROLLER_RUNTIME_SHA256,
  };
};
