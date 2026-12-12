import { required, serverError } from '../failures.ts';
import { registryHost } from '../pki.ts';
import { dockerSocketPath } from '../platform.ts';
import { runProcess } from '../process.ts';
import type { K3dServerState } from '../server.schema.ts';
import { removeServerApiKey } from '../api-key-file.ts';
import {
  hasServerKubeconfig,
  readK3dServerState,
  removeServerFiles,
  withServerMutationLock,
} from '../state.ts';
import {
  containerExists,
  containerLabel,
  registryContainerId,
  removeOwnedNetwork,
} from './docker.ts';
import { removeLocalImages } from './docker-images.ts';
import { stopRuntimeImageDownload } from '../runtime-images.ts';
import {
  chartSelector,
  k3dTarget,
  nodeHosts,
  ownershipValue,
  serverCluster,
  serverHost,
  serverNamespace,
  type ToolTarget,
} from './names.ts';
import { deleteOwnedSecrets } from './secrets/owned.ts';
import { k3d, kubectlContainer } from './tools.ts';

export const chartPvcNames = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<string[]> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'pvc',
      '--selector',
      chartSelector,
      '--output',
      'name',
    ]),
    'RESET_DELETE_FAILED',
    'kubectl could not list the chart data volumes.',
    'Check that the malm namespace exists, then run malm server reset again.',
  );
  return [
    ...new Set(
      result.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => line.replace(/^persistentvolumeclaim\//u, ''))
        .filter((name) => /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u.test(name)),
    ),
  ];
};

export const serverDown = (
  ...args: Parameters<typeof removeServer>
): ReturnType<typeof removeServer> => withServerMutationLock(() => removeServer(...args));

type ClusterNode = { name: string; owned: boolean };

/** A partially removed cluster can leave either agent, so each remaining node is inspected. */
const inspectClusterNodes = async (run: typeof runProcess): Promise<ClusterNode[]> => {
  const nodes: ClusterNode[] = [];
  for (const name of nodeHosts) {
    if (await containerExists(run, name)) {
      nodes.push({ name, owned: (await containerLabel(run, name)) === ownershipValue });
    }
  }
  return nodes;
};

/** k3d deletes all members by cluster name, so no node may belong to someone else. */
const foreignNodeOf = (nodes: ClusterNode[]): string | undefined => {
  const foreignNode = nodes.find(({ owned }) => !owned)?.name;
  if (foreignNode && nodes.some(({ owned }) => owned)) {
    throw serverError(
      'CLUSTER_DELETE_FAILED',
      `The local cluster cannot be deleted while ${foreignNode} has a different owner.`,
      'Review the node in Docker before retrying malm server down. The local cluster and its state were preserved.',
    );
  }
  return foreignNode;
};

const removeClusterNodes = async (options: {
  run: typeof runProcess;
  nodes: ClusterNode[];
  foreignNode: string | undefined;
  state: K3dServerState;
  warnings: string[];
}): Promise<boolean> => {
  const { run, nodes, foreignNode, state, warnings } = options;
  if (nodes.length === 0) {
    return false;
  }
  if (foreignNode) {
    warnings.push(
      foreignNode === serverHost
        ? `A k3d cluster named ${serverCluster} exists but this CLI did not create it; it was left untouched.`
        : `A k3d agent node named ${foreignNode} exists but this CLI did not create it; it was left untouched.`,
    );
    return false;
  }
  // Delete the recorded Secrets by name first; the cluster delete would
  // remove them anyway, but a warning keeps this step non-blocking.
  if (nodes.some(({ name }) => name === serverHost) && (await hasServerKubeconfig())) {
    await deleteOwnedSecrets({ run, target: k3dTarget(), state, warnings });
  }
  required(
    await k3d(run, { args: ['cluster', 'delete', serverCluster], socket: dockerSocketPath() }),
    'CLUSTER_DELETE_FAILED',
    'The local cluster could not be deleted.',
    'Check Docker Desktop, then run malm server down again. Nothing else was removed.',
  );
  return true;
};

const removeRegistry = async (options: {
  run: typeof runProcess;
  registryId: string | undefined;
  state: K3dServerState;
  warnings: string[];
}): Promise<boolean> => {
  const { run, registryId, state, warnings } = options;
  if (registryId === undefined) {
    return false;
  }
  if (registryId !== state.registry_container_id) {
    warnings.push(
      `Registry container ${registryHost} could not be verified against the local record and was left in place. Review it in Docker before removing it manually.`,
    );
    return false;
  }
  // Remove by ID so a replacement that takes the name cannot be deleted.
  required(
    await run(['docker', 'rm', '--force', '--volumes', registryId]),
    'REGISTRY_DELETE_FAILED',
    'The local image registry could not be deleted.',
    'Check Docker, then run malm server down again.',
  );
  return true;
};

const recordedRegistryId = (run: typeof runProcess, state: K3dServerState) =>
  state.registry_created ? registryContainerId(run) : Promise.resolve(undefined);

const removeWithoutRecord = async (run: typeof runProcess, removeImages: boolean | undefined) => {
  await removeServerFiles();
  const warnings: string[] = [];
  return {
    cluster: serverCluster,
    removed: false,
    profile_removed: false,
    warnings,
    ...(removeImages ? { images: await removeLocalImages(run, warnings) } : {}),
  };
};

const removeServer = async (
  dependencies: {
    run?: typeof runProcess;
    removeImages?: boolean;
  } = {},
) => {
  const run = dependencies.run ?? runProcess;
  await stopRuntimeImageDownload(run);
  const state = await readK3dServerState();
  if (!state) {
    return removeWithoutRecord(run, dependencies.removeImages);
  }
  const warnings: string[] = [];
  const nodes = await inspectClusterNodes(run);
  const foreignNode = foreignNodeOf(nodes);
  const registryId = await recordedRegistryId(run, state);
  const clusterRemoved = await removeClusterNodes({ run, nodes, foreignNode, state, warnings });
  const registryRemoved = await removeRegistry({ run, registryId, state, warnings });
  // Retry the network cleanup whenever this CLI's record still exists and no
  // foreign node owns the k3d network name: a failed network or registry
  // delete leaves the cluster gone, so the next run must still remove it.
  if (!foreignNode) {
    await removeOwnedNetwork(run, warnings);
  }
  const profileRemoved = await removeServerApiKey();
  await removeServerFiles();
  return {
    cluster: serverCluster,
    removed: clusterRemoved || registryRemoved,
    profile_removed: profileRemoved,
    warnings,
    ...(dependencies.removeImages ? { images: await removeLocalImages(run, warnings) } : {}),
  };
};

/**
 * Remove the Kubernetes install this machine recorded. `malm server down` calls
 * this inside its own lock, so an older local server can still be removed after
 * Compose became the runtime `up` installs.
 */
export const removeK3dServer = removeServer;
