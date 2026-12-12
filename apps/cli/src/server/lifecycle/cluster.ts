import { randomUUID } from 'node:crypto';
import { required, serverError } from '../failures.ts';
import { k3sImage } from '../images.ts';
import {
  localRegistryAddress,
  nodeRegistryMounts,
  registriesConfigMount,
  registryContainerMounts,
  registryPkiPaths,
  serverRegistry,
} from '../pki.ts';
import type { runProcess } from '../process.ts';
import type { K3dServerState } from '../server.schema.ts';
import { hasServerKubeconfig, writeServerKubeconfig, writeServerState } from '../state.ts';
import type { ServerAdminIdentity } from './admin.ts';
import { createdRegistryId } from './docker.ts';
import {
  allNodeFilters,
  apiNodePort,
  childPools,
  k3dApiPort,
  ownershipLabel,
  ownershipValue,
  registryPort,
  serverCluster,
  serverHost,
  serverNodeFilter,
  serverOrigin,
  trialAgentFilter,
} from './names.ts';
import { k3d } from './tools.ts';

const rewriteKubeconfig = (contents: string): string => {
  const rewritten = contents.replace(
    /^(\s*)server:\s+\S+\s*$/mu,
    `$1server: https://${serverHost}:6443`,
  );
  if (!rewritten.includes(`server: https://${serverHost}:6443`)) {
    throw serverError(
      'KUBECONFIG_INVALID',
      'k3d returned a kubeconfig without a server address.',
      'Delete the cluster with malm server down, then run malm server up again.',
    );
  }
  return rewritten;
};

/** The model gateway claims a re-run keeps, so a later `down` still deletes only what Malm created. */
const keptModelGateway = (existing: K3dServerState | undefined): Partial<K3dServerState> => ({
  ...(existing?.model_config_secret === undefined
    ? {}
    : { model_config_secret: existing.model_config_secret }),
  ...(existing?.model_config_secret_created === true ? { model_config_secret_created: true } : {}),
  ...(existing?.model_gateway_address === undefined
    ? {}
    : { model_gateway_address: existing.model_gateway_address }),
});

const keptRegistryAndImages = (existing: K3dServerState | undefined): Partial<K3dServerState> => ({
  ...(existing?.pki_created === true ? { pki_created: true } : {}),
  ...(existing?.registry_secrets_created === true ? { registry_secrets_created: true } : {}),
  // Reset reuses the recorded images, so it keeps the digests a successful
  // build recorded; a rerun overwrites them once its own pushes succeed.
  ...(existing?.controller_images === undefined
    ? {}
    : { controller_images: existing.controller_images }),
});

const keptController = (existing: K3dServerState | undefined): Partial<K3dServerState> => ({
  ...(existing?.controller_id === undefined ? {} : { controller_id: existing.controller_id }),
  ...(existing?.trial_apparmor === undefined ? {} : { trial_apparmor: existing.trial_apparmor }),
  ...(existing?.trial_apparmor_warning === undefined
    ? {}
    : { trial_apparmor_warning: existing.trial_apparmor_warning }),
});

const recordBase = (options: {
  port: number;
  tag?: string | undefined;
  admin: ServerAdminIdentity | undefined;
  existing?: K3dServerState | undefined;
  extra?: Partial<K3dServerState>;
}): K3dServerState => {
  const { existing } = options;
  const identity = options.admin ?? existing?.admin;
  return {
    schema_version: 2,
    runtime: 'k3d',
    cluster: serverCluster,
    registry: serverRegistry,
    registry_created: existing?.registry_created === true,
    status: 'in_progress',
    port: options.port,
    origin: serverOrigin(options.port),
    profile: 'local',
    // A k3d record is written before its images are built, so the tag arrives
    // with the build and an interrupted first run records none.
    ...(options.tag === undefined ? {} : { image_tag: options.tag }),
    ...(identity ? { admin: identity } : {}),
    // Ownership survives a re-run, so a later `down` still deletes only what
    // Malm created. `extra` may override either field.
    ...keptModelGateway(existing),
    ...keptRegistryAndImages(existing),
    ...keptController(existing),
    ...options.extra,
  };
};

type ActivateOptions = {
  run: typeof runProcess;
  socket: string;
  port: number;
  existing: K3dServerState | undefined;
  clusterExists: boolean;
  registryExists: boolean;
  nodeImage: string;
  /** Absent on a first k3d run: the images are built once the registry exists. */
  tag?: string | undefined;
  admin: ServerAdminIdentity | undefined;
  /** The PKI this run created or reused, before the registry mounts it. */
  pki: string;
};

const registryFields = (
  existing: K3dServerState | undefined,
  registryExists: boolean,
): Partial<K3dServerState> =>
  registryExists
    ? {
        registry_created: existing?.registry_created === true,
        ...(existing?.registry_container_id === undefined
          ? {}
          : { registry_container_id: existing.registry_container_id }),
      }
    : { registry_created: true };

const initialRecord = (options: ActivateOptions): K3dServerState => {
  const { port, existing, registryExists, tag, admin } = options;
  const record = recordBase({
    port,
    // A resume before the rebuild keeps the last recorded tag; the fresh build
    // overwrites it with the content tag it inspects.
    tag: tag ?? existing?.image_tag,
    admin,
    existing,
    extra: {
      ...registryFields(existing, registryExists),
      // The certificates exist before the registry is created, so an
      // interruption from here on still leaves `down` owning the directory.
      pki_created: true,
    },
  });
  // A rebuild records no digests until its own pushes succeed; only reset,
  // which passes a tag, reuses the recorded images.
  if (tag === undefined) {
    delete record.controller_images;
  }
  return record;
};

const createRegistry = async (run: typeof runProcess, socket: string, pki: string) => {
  // Use a unique destination for the non-secret config so the marker leaves no host artifact.
  const marker = `${registryPkiPaths(pki).config}:/malm-registry-create-${randomUUID()}:ro`;
  const mounts = [...registryContainerMounts(pki), marker];
  required(
    await k3d(run, {
      args: [
        'registry',
        'create',
        serverRegistry,
        '--port',
        `127.0.0.1:${String(registryPort)}`,
        ...mounts.flatMap((mount) => ['--volume', mount]),
      ],
      socket,
    }),
    'REGISTRY_CREATE_FAILED',
    'The local image registry could not be created.',
    `Check Docker Desktop and that port ${String(registryPort)} is free, then retry.`,
  );
  return createdRegistryId(run, mounts);
};

const clusterCreateArgs = ({
  port,
  nodeImage,
  pki,
}: {
  port: number;
  nodeImage: string;
  pki: string;
}): string[] => [
  'cluster',
  'create',
  serverCluster,
  '--agents',
  String(childPools.length),
  '--no-lb',
  // A managed subnet pins the server node's IP; k3s dies when it changes after a Docker restart.
  '--subnet',
  'auto',
  '--kubeconfig-update-default=false',
  '--wait',
  '--api-port',
  `127.0.0.1:${String(k3dApiPort)}`,
  '--port',
  `127.0.0.1:${String(port)}:${String(apiNodePort)}@${serverNodeFilter}:direct`,
  '--registry-config',
  registriesConfigMount,
  '--registry-use',
  localRegistryAddress,
  ...nodeRegistryMounts(allNodeFilters, pki).flatMap((mount) => ['--volume', mount]),
  ...(nodeImage !== k3sImage
    ? ['--volume', `/sys/kernel/security:/sys/kernel/security:ro@${allNodeFilters}`]
    : []),
  '--runtime-label',
  `${ownershipLabel}=${ownershipValue}@${allNodeFilters}`,
  '--image',
  nodeImage,
  '--k3s-arg',
  `--disable=traefik,metrics-server,servicelb@${serverNodeFilter}`,
  '--k3s-arg',
  `--tls-san=${serverHost}@${serverNodeFilter}`,
  '--k3s-node-label',
  `malm.io/compute=true@${trialAgentFilter}`,
  '--k3s-node-label',
  `malm.io/trial-profile=split-v1@${trialAgentFilter}`,
  ...childPools.flatMap(({ pids, nodeFilter }) => [
    '--k3s-node-label',
    `malm.io/child-pids=${String(pids)}@${nodeFilter}`,
    '--k3s-arg',
    `--node-taint=malm.io/child-pids=${String(pids)}:NoSchedule@${nodeFilter}`,
    '--k3s-arg',
    `--kubelet-arg=pod-max-pids=${String(pids)}@${nodeFilter}`,
  ]),
];

const createClusterNodes = async (options: {
  run: typeof runProcess;
  socket: string;
  port: number;
  nodeImage: string;
  pki: string;
}) => {
  const { run, socket, port, pki } = options;
  required(
    await k3d(run, {
      args: clusterCreateArgs(options),
      socket,
      mounts: [`${registryPkiPaths(pki).registries}:${registriesConfigMount}:ro`],
    }),
    'CLUSTER_CREATE_FAILED',
    'The k3d cluster could not be created.',
    `Check that Docker has enough memory and that ports ${String(port)} and ${String(k3dApiPort)} are free, then retry.`,
  );
};

const saveKubeconfig = async (run: typeof runProcess, socket: string) => {
  const kubeconfig = required(
    await k3d(run, { args: ['kubeconfig', 'get', serverCluster], socket }),
    'KUBECONFIG_GET_FAILED',
    'k3d did not return the cluster kubeconfig.',
    'Delete the cluster with malm server down, then run malm server up again.',
  );
  await writeServerKubeconfig(rewriteKubeconfig(kubeconfig.stdout));
};

/**
 * Write a record before the first create, then save the registry ID as soon
 * as it is available. The cluster carries its own ownership label.
 * The record is written with `status: in_progress` and completed once the
 * cluster and kubeconfig exist.
 */
export const activateCluster = async (options: ActivateOptions): Promise<K3dServerState> => {
  const { run, socket, port, clusterExists, registryExists, nodeImage, pki } = options;
  const record = initialRecord(options);
  await writeServerState(record);
  if (!registryExists) {
    record.registry_container_id = await createRegistry(run, socket, pki);
    await writeServerState(record);
  }
  if (!clusterExists) {
    await createClusterNodes({ run, socket, port, nodeImage, pki });
  }
  if (!clusterExists || !(await hasServerKubeconfig())) {
    await saveKubeconfig(run, socket);
  }
  return record;
};

export const assertPortFree = async (options: {
  portInUse: (port: number) => Promise<boolean>;
  role: 'api' | 'k3d-api' | 'registry';
  value: number;
  port: number;
}): Promise<void> => {
  const { portInUse, role, value, port } = options;
  if (!(await portInUse(value))) {
    return;
  }
  const hints = {
    api: `Stop the process using ${String(port)}, or run malm server up --port <port>.`,
    'k3d-api': `Stop the process using ${String(k3dApiPort)}; the local cluster reserves it for the Kubernetes API.`,
    registry: `Stop the process using ${String(registryPort)}; the local cluster reserves it for its image registry.`,
  } as const;
  throw serverError('PORT_IN_USE', `Port ${String(value)} is already in use.`, hints[role], {
    port: value,
    role,
  });
};
