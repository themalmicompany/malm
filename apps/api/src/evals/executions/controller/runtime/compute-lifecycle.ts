import { measureControllerPhase } from '../telemetry.ts';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { Database } from '../../../../database/connection.ts';
import { sha256Schema } from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { readTrialReleaseReceipt } from '../capture/receipts.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubernetesKubeconfig, kubernetesControl } from '../control.ts';
import { optionalControllerFact, readControllerFact, saveControllerFact } from '../state.ts';
import {
  computeAllocationSchema,
  computeCaptureFailedSchema,
  computeNoStartReadySchema,
  computeReleaseProofSchema,
  computeStopProofSchema,
} from './compute.schema.ts';
import type { ComputeAllocation } from './compute.schema.ts';

const original = async (config: ExecutionControllerConfig, allocation: ComputeAllocation) => {
  const root = join(config.CONTROLLER_STATE_DIRECTORY, 'compute', allocation.name);
  const saved = await readControllerFact(join(root, 'placement.json'), computeAllocationSchema);
  if (
    saved.placement.artifact_sha256 !== config.CONTROLLER_RUNTIME_SHA256 ||
    !isDeepStrictEqual(saved, allocation)
  ) {
    throw new Error('Compute lifecycle differs from the original durable allocation.');
  }
  const { placement } = saved;
  return {
    root,
    request: {
      protocol: 'controller_compute_v1' as const,
      kubeconfig: controllerKubernetesKubeconfig(config),
      identity: {
        name: saved.name,
        namespace: saved.namespace,
        uid: placement.pod_uid,
        disk_uid: placement.claim_uid,
        volume_uid: placement.volume_uid,
        volume_name: placement.volume_name,
        node_name: placement.node_name,
        node_uid: placement.node_uid,
      },
    },
  };
};

export const stopComputeRuntime = async (
  config: ExecutionControllerConfig,
  allocation: ComputeAllocation,
) => {
  const { root, request } = await original(config, allocation);
  const path = join(root, 'runtime-stopped.json');
  const saved = await optionalControllerFact(path, computeStopProofSchema);
  const proof =
    saved ??
    computeStopProofSchema.parse(
      await measureControllerPhase('stop', () =>
        kubernetesControl(config, { ...request, operation: 'stop' }),
      ),
    );
  if (!isDeepStrictEqual(proof.identity, request.identity)) {
    throw new Error('Compute stop proof differs from the original pod and node.');
  }
  if (!saved) {
    await saveControllerFact(path, proof);
  }
  return proof;
};

export const releaseComputeWorkspace = async (
  config: ExecutionControllerConfig,
  allocation: ComputeAllocation,
  acknowledgement_sha256: string,
) => {
  const { root, request } = await original(config, allocation);
  sha256Schema.parse(acknowledgement_sha256);
  const stopped = await readControllerFact(
    join(root, 'runtime-stopped.json'),
    computeStopProofSchema,
  );
  if (!isDeepStrictEqual(stopped.identity, request.identity)) {
    throw new Error('Compute workspace release requires the original pod stop proof.');
  }
  await saveControllerFact(join(root, 'workspace-release-requested.json'), {
    identity: request.identity,
    acknowledgement_sha256,
  });
  const path = join(root, 'workspace-released.json');
  const saved = await optionalControllerFact(path, computeReleaseProofSchema);
  const proof =
    saved ??
    computeReleaseProofSchema.parse(
      await kubernetesControl(config, { ...request, operation: 'release', acknowledgement_sha256 }),
    );
  if (
    !isDeepStrictEqual(proof.identity, request.identity) ||
    proof.acknowledgement_sha256 !== acknowledgement_sha256
  ) {
    throw new Error('Compute workspace release differs from its acknowledgement.');
  }
  if (!saved) {
    await saveControllerFact(path, proof);
  }
  return proof;
};

/** A shared claim outlives every member's individual task or verified capture. */
export const releaseSettledComputeGroup = async (
  config: ExecutionControllerConfig,
  pool: Database,
  { allocation, scopes }: { allocation: ComputeAllocation; scopes: ControllerScope[] },
) => {
  const ordered = [...scopes].sort((left, right) => left.trial_id.localeCompare(right.trial_id));
  const acknowledgements = await Promise.all(
    ordered.map(async (scope) => {
      const root = join(
        config.CONTROLLER_STATE_DIRECTORY,
        'runs',
        scope.execution_id,
        scope.trial_id,
        String(scope.attempt),
      );
      const unstarted = await optionalControllerFact(
        join(root, 'compute-no-start-ready.json'),
        computeNoStartReadySchema,
      );
      if (unstarted) {
        if (
          unstarted.compute_name !== allocation.name ||
          !isDeepStrictEqual(unstarted.scope, scope)
        ) {
          throw new Error('Unstarted compute release differs from its original group.');
        }
        return canonicalJson(toJsonValue(unstarted)).hash;
      }
      const failed = await optionalControllerFact(
        join(root, 'capture-failed.json'),
        computeCaptureFailedSchema,
      );
      if (failed) {
        if (failed.compute_name !== allocation.name || !isDeepStrictEqual(failed.scope, scope)) {
          throw new Error('Failed capture release differs from its original group.');
        }
        return canonicalJson(toJsonValue(failed)).hash;
      }
      return (await readTrialReleaseReceipt(pool, scope))?.proof.acknowledgement_sha256;
    }),
  );
  if (!acknowledgements.every((ack) => ack !== undefined)) {
    return null;
  }
  return releaseComputeWorkspace(
    config,
    allocation,
    canonicalJson(toJsonValue(acknowledgements)).hash,
  );
};
