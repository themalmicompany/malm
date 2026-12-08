import { setTimeout as delay } from 'node:timers/promises';
import { CliError } from '../errors.ts';
import { listCredentialProfiles, removeCredentialProfile } from '../credentials/credentials.ts';
import { withCredentialProfileLock } from '../credentials/lock.ts';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { modelConfigSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { profileEntryName } from '../api-client/account.ts';
import { buildApparmorNodeImage, detectTrialApparmor } from './apparmor.ts';
import {
  connectionKeysManifest,
  connectionKeysSecretKey,
  connectionKeysSecretName,
  createConnectionKeyFile,
  parseConnectionKeyFile,
} from './connection-keys.ts';
import { trackBuild } from './build-progress.ts';
import { buildAndPushControllerImages, pullControllerImages } from './controller-images.ts';
import { redactToolOutput, required, serverError } from './failures.ts';
import {
  apiBuildImage,
  localImageRepositories,
  apiContentTag,
  apiImageRepository,
  helmImage,
  k3dImage,
  k3sImage,
  kubectlImage,
} from './images.ts';
import {
  localControllerValues,
  modelKeyRecoveryHint,
  preparationDnsCidrs,
  trialAddress,
} from './local-controller.ts';
import { dockerSocketPath, hostPlatform, lowMemoryHint, type HostPlatform } from './platform.ts';
import { isLoopbackPortInUse } from './ports.ts';
import {
  buildModelGatewayConfig,
  modelConfigRevision,
  hasProviderKey,
  claudePlanModels,
  modelConfigSecretName,
  modelConfigManifest,
  modelGatewayOrigin,
  readProviderKeys,
  redactModelConfig,
  type ModelGatewayConfig,
  type ModelProviderKeys,
  type ProviderKeyAnswer,
} from './model-gateway.ts';
import {
  ensureServerPki,
  localRegistryAddress,
  nodeRegistryMounts,
  redactPem,
  registriesConfigMount,
  registryCaSecretName,
  registryContainerMounts,
  registryHost,
  registryPushSecretName,
  registryPkiPaths,
  registrySecretsManifest,
  serverPkiIsValid,
  serverRegistry,
} from './pki.ts';
import { runProcess } from './process.ts';
import {
  adminCreateResultSchema,
  adminErrorSchema,
  controllerDeploymentSchema,
  createdRegistrySchema,
  dockerContainerIdSchema,
  helmReleaseListSchema,
  installMigrationJobSchema,
  kubernetesSecretSchema,
  serverUpOptionsSchema,
  type ServerState,
  crictlImagesSchema,
} from './server.schema.ts';
import { enginePlatformImages, readServerImages, releaseSource } from './server-images.ts';
import { requireLocalRuntimeSource, requireServerSource } from './source.ts';
import { refuseActiveExecutionsOnReleaseChange } from './active-executions.ts';
import {
  hasServerKubeconfig,
  readServerState,
  removeServerFiles,
  serverDirectory,
  serverKubeconfigPath,
  withServerMutationLock,
  writeServerKubeconfig,
  writeServerState,
} from './state.ts';

export { redactToolOutput, required, serverError };
export { modelKeyMissingWarning } from './local-controller.ts';

export const serverCluster = 'malm';
export const serverRelease = 'malm';
const serverContext = 'k3d-malm';
export const serverNamespace = 'malm';
export const k3dApiPort = 6445;
export const registryPort = 5001;
const apiNodePort = 31300;
const minimumDockerMemoryBytes = 6 * 1024 ** 3;

const serverHost = `k3d-${serverCluster}-server-0`;
const agentHost = `k3d-${serverCluster}-agent-0`;
const preparationAgentHost = `k3d-${serverCluster}-agent-1`;
const nodeHosts = [serverHost, agentHost, preparationAgentHost] as const;
export const verifyLocalTrialApparmor = (run: typeof runProcess, source: string) =>
  detectTrialApparmor(run, nodeHosts, source);

const network = `k3d-${serverCluster}`;
const kubeconfigMount = '/kubeconfig';
/** Use separate kubelet PID limits for trial and preparation workers. */
const trialAgentFilter = 'agent:0';
const childPools = [
  { pids: 192, nodeFilter: trialAgentFilter },
  { pids: 128, nodeFilter: 'agent:1' },
];
const serverNodeFilter = 'server:0';
const allNodeFilters = [serverNodeFilter, ...childPools.map(({ nodeFilter }) => nodeFilter)].join(
  ';',
);
const ownershipLabel = 'malm.io/owner';
const ownershipValue = 'malm-cli';
const chartSelector = `app.kubernetes.io/instance=${serverRelease},app.kubernetes.io/name=malm`;
/** The chart-generated gateway TLS Secret and the labels that make it this release's. */
export const modelGatewayTlsSecretName = `${serverRelease}-model-gateway-tls`;
const gatewayTlsSelector = `app.kubernetes.io/instance=${serverRelease},app.kubernetes.io/component=model-gateway`;

export type ServerPhase =
  'preflight' | 'build' | 'cluster' | 'import' | 'install' | 'admin' | 'profile';

/** The kubeconfig and context every Helm and kubectl call must name explicitly. */
export type ToolTarget = {
  kubeconfig: string;
  context: string;
};

export const k3dTarget = (): ToolTarget => ({
  kubeconfig: serverKubeconfigPath(),
  context: serverContext,
});

/** One origin builder for the chart, the record and the next-step text. */
const serverOrigin = (port: number): string => `http://127.0.0.1:${String(port)}`;

const dockerUnavailable = (): CliError =>
  serverError(
    'DOCKER_UNAVAILABLE',
    'Docker is not available.',
    'Install Docker and start it, then retry `malm server up`.',
  );

const dockerMemoryBytes = async (run: typeof runProcess): Promise<number> => {
  let result: Awaited<ReturnType<typeof runProcess>>;
  try {
    result = await run(['docker', 'info', '--format', '{{.MemTotal}}']);
  } catch {
    throw dockerUnavailable();
  }
  if (result.code !== 0) {
    throw dockerUnavailable();
  }
  const bytes = Number(result.stdout.trim());
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw dockerUnavailable();
  }
  return bytes;
};

const dockerHasApparmor = async (run: typeof runProcess): Promise<boolean> => {
  const result = await run([
    'docker',
    'info',
    '--format',
    '{{range .SecurityOptions}}{{println .}}{{end}}',
  ]);
  if (result.code !== 0) {
    throw dockerUnavailable();
  }
  return result.stdout
    .split('\n')
    .some((option) => option.trim().split(',')[0] === 'name=apparmor');
};

const inspectContainer = async (
  run: typeof runProcess,
  name: string,
  format: string,
): Promise<string | undefined> => {
  let result: Awaited<ReturnType<typeof runProcess>>;
  try {
    result = await run(['docker', 'inspect', '--format', format, '--type=container', name]);
  } catch {
    throw dockerUnavailable();
  }
  const error = result.stderr.trim().replace(/^Error(?: response from daemon)?: /u, '');
  if (result.code === 1 && error === `No such container: ${name}`) {
    return undefined;
  }
  return required(
    result,
    'DOCKER_UNAVAILABLE',
    `Docker could not inspect the container ${name}.`,
    'Check that Docker is running and that the current Docker context is accessible, then retry.',
  ).stdout.trim();
};

/** The container's Docker state, or undefined when Docker confirms absence. */
export const containerStatus = (run: typeof runProcess, name: string) =>
  inspectContainer(run, name, '{{.State.Status}}');

const containerLabel = (run: typeof runProcess, name: string) =>
  inspectContainer(run, name, `{{index .Config.Labels "${ownershipLabel}"}}`);

const registryContainerId = async (run: typeof runProcess): Promise<string | undefined> => {
  const id = await inspectContainer(run, registryHost, '{{.Id}}');
  if (id !== undefined && !dockerContainerIdSchema.safeParse(id).success) {
    throw serverError(
      'DOCKER_UNAVAILABLE',
      `Docker returned an invalid container ID for ${registryHost}.`,
      'Check the current Docker context and retry.',
    );
  }
  return id;
};

/** A Docker network's k3d app label and how many containers are attached, or undefined when absent. */
const inspectNetwork = async (
  run: typeof runProcess,
  name: string,
): Promise<{ app: string; containers: number } | undefined> => {
  let result: Awaited<ReturnType<typeof runProcess>>;
  try {
    result = await run([
      'docker',
      'network',
      'inspect',
      '--format',
      '{{with .Labels}}{{index . "app"}}{{end}}|{{len .Containers}}',
      name,
    ]);
  } catch {
    throw dockerUnavailable();
  }
  const error = result.stderr.trim().replace(/^Error(?: response from daemon)?: /u, '');
  if (
    result.code === 1 &&
    (error === `network ${name} not found` || error === `No such network: ${name}`)
  ) {
    return undefined;
  }
  const output = required(
    result,
    'DOCKER_UNAVAILABLE',
    `Docker could not inspect the network ${name}.`,
    'Check that Docker is running and that the current Docker context is accessible, then retry.',
  ).stdout.trim();
  const [app, containers] = output.split('|');
  if (app === undefined || containers === undefined || !/^\d+$/u.test(containers)) {
    throw serverError(
      'DOCKER_UNAVAILABLE',
      `Docker returned an unreadable inspection for the network ${name}.`,
      'Check the current Docker context and retry.',
    );
  }
  return { app, containers: Number(containers) };
};

/**
 * Remove the k3d network after the cluster and the owned registry are gone.
 * k3d keeps the network while the registry is still attached, so this runs
 * last and never removes a network that has containers or another owner.
 */
const removeOwnedNetwork = async (run: typeof runProcess, warnings: string[]): Promise<void> => {
  const inspected = await inspectNetwork(run, network);
  if (inspected === undefined) {
    return;
  }
  if (inspected.app !== 'k3d') {
    warnings.push(`The Docker network ${network} is not owned by k3d; it was left untouched.`);
    return;
  }
  if (inspected.containers > 0) {
    warnings.push(
      `The Docker network ${network} still has ${String(inspected.containers)} attached container${
        inspected.containers === 1 ? '' : 's'
      }; it was left untouched.`,
    );
    return;
  }
  required(
    await run(['docker', 'network', 'rm', network]),
    'NETWORK_DELETE_FAILED',
    'The k3d Docker network could not be deleted.',
    'Check Docker, then run malm server down again.',
  );
};

export const assertRegistryIdentity = async (
  run: typeof runProcess,
  state: ServerState | undefined,
): Promise<void> => {
  const id = await registryContainerId(run);
  if (id === undefined || !state?.registry_created || id !== state.registry_container_id) {
    throw serverError(
      'REGISTRY_EXISTS',
      `Malm could not verify ${registryHost} against the local server record.`,
      id === undefined
        ? 'Check the current Docker context and run malm server up to restore the registry.'
        : 'Review the registry in Docker. Malm reuses only the registry recorded by server up.',
    );
  }
};

const createdRegistryId = async (run: typeof runProcess, mounts: string[]): Promise<string> => {
  // k3d 5.9.0 forwards --volume to HostConfig.Binds and reports only the name.
  // Read the ID and binds, including the per-create marker, from one Docker snapshot.
  const snapshot = await inspectContainer(
    run,
    registryHost,
    '{"id":{{json .Id}},"binds":{{json .HostConfig.Binds}}}',
  );
  if (snapshot !== undefined) {
    try {
      const { id, binds } = createdRegistrySchema.parse(JSON.parse(snapshot));
      if (binds?.length === mounts.length && mounts.every((mount) => binds.includes(mount))) {
        return id;
      }
    } catch {
      // An invalid inspection cannot establish ownership.
    }
  }
  throw serverError(
    'REGISTRY_CREATE_FAILED',
    `Docker could not verify the registry mounts for ${registryHost} after k3d created it.`,
    'Check the registry in Docker before retrying. Malm did not record a registry container ID.',
  );
};

const containerExists = async (run: typeof runProcess, name: string): Promise<boolean> =>
  (await containerStatus(run, name)) !== undefined;

/** Ownership lives on the server container's Docker labels, not on a state file. */
export const clusterOwned = async (run: typeof runProcess): Promise<boolean> =>
  (await containerLabel(run, serverHost)) === ownershipValue;

/** Docker's view of a node container: state, restarting, restart count and k3d's pinned IP label. */
export const nodeHealthFormat =
  '{{.State.Status}} {{.State.Restarting}} {{.RestartCount}} {{index .Config.Labels "k3d.node.staticIP"}}';
const nodeHealthPollMs = 5000;
// About 90 s: k3s on an agent that got a new IP fails a few times, then re-registers by itself.
const nodeHealthPolls = 18;

const readNodeHealth = async (run: typeof runProcess, node: string) => {
  const health = await inspectContainer(run, node, nodeHealthFormat);
  if (health === undefined) {
    return undefined;
  }
  const [status = '', restarting = '', restarts = '', ...label] = health.split(' ');
  // Docker prints a missing label as `<no value>`.
  const staticIp = label.join(' ');
  return {
    status,
    restarting: restarting === 'true',
    restarts: Number(restarts) || 0,
    pinned: staticIp !== '' && staticIp !== '<no value>',
  };
};

/**
 * A crash-looping node otherwise first shows up as a misleading AppArmor or API
 * error later in `up`, so name it, with its last fatal log line, before any work.
 * The restart count is cumulative, so a node only fails while it is still down
 * or still restarting after a bounded wait.
 */
const assertClusterNodesHealthy = async (
  run: typeof runProcess,
  sleep: (ms: number) => Promise<unknown>,
) => {
  for (const node of nodeHosts) {
    let health = await readNodeHealth(run, node);
    if (health === undefined) {
      continue;
    }
    let settled = false;
    for (let poll = 0; ; poll += 1) {
      const up = health.status === 'running' && !health.restarting;
      // A node that has restarted before must keep its count across one poll to count as settled.
      if (up && (health.restarts === 0 || settled)) {
        break;
      }
      if (poll === nodeHealthPolls) {
        break;
      }
      const previous = health.restarts;
      await sleep(nodeHealthPollMs);
      health = (await readNodeHealth(run, node)) ?? { ...health, status: 'removed' };
      settled = up && health.restarts === previous;
    }
    if (health.status === 'running' && !health.restarting) {
      continue;
    }
    const logs = await run(['docker', 'logs', '--tail', '200', node]);
    const fatalLine = `${logs.stdout}\n${logs.stderr}`
      .split('\n')
      .filter((line) => line.includes('level=fatal'))
      .at(-1);
    const fatal = fatalLine ? redactToolOutput(fatalLine).slice(0, 500) : undefined;
    // Only an unpinned server node cannot recover a changed IP; agents re-register by themselves.
    const unrecoverable =
      node === serverHost &&
      !health.pinned &&
      fatal?.includes('failed to find interface with specified node ip') === true;
    throw serverError(
      'CLUSTER_NODE_UNHEALTHY',
      `The local cluster node ${node} is not healthy after ${String((nodeHealthPolls * nodeHealthPollMs) / 1000)} seconds (state ${health.status}, ${health.restarting ? 'restarting' : 'not restarting'}).` +
        (fatal ? ` Its last fatal log line: ${fatal}` : ''),
      unrecoverable
        ? 'The server node got a new Docker IP address after a restart, and this cluster was created by an older Malm without a fixed one, so it cannot start again. Back up anything you need, then run malm server down and malm server up. down deletes the local server data; clusters created by this version keep their address.'
        : `Wait a minute and run malm server up again; a node often recovers by itself after a restart. If it keeps failing, read docker logs ${node} for the cause.`,
      {
        node,
        state: health.status,
        restarting: health.restarting,
        restart_count: health.restarts,
        pinned: health.pinned,
      },
    );
  }
};

export const requirePreparationPool = async (run: typeof runProcess): Promise<void> => {
  if (
    !(await containerExists(run, preparationAgentHost)) ||
    (await containerLabel(run, preparationAgentHost)) !== ownershipValue
  ) {
    throw serverError(
      'SERVER_CLUSTER_OUTDATED',
      'The local cluster is missing its owned 128-PID preparation node.',
      'Run malm server down, then malm server up to recreate the cluster with both child-pod pools.',
    );
  }
};

/** `docker run` with the daemon socket and any host files k3d itself must read. */
const k3d = (run: typeof runProcess, args: string[], socket: string, mounts: string[] = []) =>
  run([
    'docker',
    'run',
    '--rm',
    '--volume',
    `${socket}:/var/run/docker.sock`,
    ...mounts.flatMap((mount) => ['--volume', mount]),
    k3dImage,
    ...args,
  ]);

const importAttempts = 3;

/** Node names whose containerd lacks the image; containerd stores it as `docker.io/<ref>`. */
const nodesMissingImage = async (run: typeof runProcess, image: string) => {
  const missing: string[] = [];
  for (const node of nodeHosts) {
    const listed = await run(['docker', 'exec', node, 'crictl', 'images', '-o', 'json']);
    let present = false;
    try {
      const { images } = crictlImagesSchema.parse(JSON.parse(listed.stdout));
      present = (images ?? []).some(({ repoTags }) =>
        (repoTags ?? []).some((tag) => tag === image || tag === `docker.io/${image}`),
      );
    } catch {
      // An unreadable listing counts as missing.
    }
    if (listed.code !== 0 || !present) {
      missing.push(node);
    }
  }
  return missing;
};

/**
 * `k3d image import` can exit 0 without loading the image (seen with Docker's containerd
 * snapshotter), which later stalls the install in ImagePullBackOff. Verify every node and retry.
 */
const importApiImage = async (
  run: typeof runProcess,
  image: string,
  socket: string,
  delayMs = 2000,
) => {
  let missing: string[] = [];
  for (let attempt = 1; attempt <= importAttempts; attempt += 1) {
    required(
      await k3d(run, ['image', 'import', image, '--cluster', serverCluster], socket),
      'IMAGE_IMPORT_FAILED',
      'The API image could not be imported into the cluster.',
      'Check that the image built and Docker is running, then run malm server up again.',
    );
    missing = await nodesMissingImage(run, image);
    if (missing.length === 0) {
      return;
    }
    if (attempt < importAttempts) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw serverError(
    'IMAGE_IMPORT_INCOMPLETE',
    `The API image is missing on ${missing.join(', ')} after ${String(importAttempts)} imports.`,
    'Run malm server up again. On Docker with the containerd image store, the import can silently skip nodes.',
    { nodes: missing.join(',') },
  );
};

/** The pinned kubectl image with an explicit kubeconfig and context. */
export const kubectlContainer = (
  namespace: string = serverNamespace,
  options: { init?: boolean; name?: string; stdin?: boolean; target?: ToolTarget } = {},
): string[] => {
  const target = options.target ?? k3dTarget();
  return [
    'docker',
    'run',
    '--rm',
    ...(options.init ? ['--init'] : []),
    ...(options.stdin ? ['-i'] : []),
    ...(options.name ? ['--name', options.name] : []),
    '--network',
    network,
    '--volume',
    `${target.kubeconfig}:${kubeconfigMount}:ro`,
    kubectlImage,
    '--kubeconfig',
    kubeconfigMount,
    '--context',
    target.context,
    '--namespace',
    namespace,
  ];
};

/** The pinned Helm image with an explicit kubeconfig and kube context. */
export const helmContainer = (
  target: ToolTarget = k3dTarget(),
  options: { chart?: string } = {},
): string[] => [
  'docker',
  'run',
  '--rm',
  '--network',
  network,
  '--volume',
  `${target.kubeconfig}:${kubeconfigMount}:ro`,
  ...(options.chart ? ['--volume', `${options.chart}:/chart:ro`] : []),
  helmImage,
  '--kubeconfig',
  kubeconfigMount,
  '--kube-context',
  target.context,
];

/** `helm list --all` through the runtime's tool target. */
export const listHelmReleases = async (run: typeof runProcess, target: ToolTarget) => {
  const result = required(
    await run([
      ...helmContainer(target),
      'list',
      '--namespace',
      serverNamespace,
      '--output',
      'json',
      '--all',
    ]),
    'HELM_STATUS_FAILED',
    'Helm could not report the local release.',
    'Check Docker and the cluster connection, then run malm server status again.',
  );
  try {
    return helmReleaseListSchema.parse(JSON.parse(result.stdout));
  } catch {
    throw serverError(
      'HELM_STATUS_INVALID',
      'Helm returned release data this CLI cannot read.',
      'Check the pinned Helm version in this CLI, then run malm server status again.',
    );
  }
};

const trialNamespaceDefault = 'malm-trials';

/** The trial namespace the recorded controller writes to; no current context is read. */
export const controllerNamespace = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<string> => {
  const result = await run([
    ...kubectlContainer(serverNamespace, { target }),
    'get',
    'deployment',
    `${serverRelease}-controller`,
    '--output',
    'json',
  ]);
  if (result.code !== 0) {
    if (/(?:NotFound|not found)/u.test(result.stderr)) {
      throw serverError(
        'CONTROLLER_NOT_ENABLED',
        'This local Malm server did not enable the trial controller.',
        'Trial pods only exist with the controller. Run malm server up from a checkout that enables it, or use malm server logs api to inspect the API.',
      );
    }
    const stderr = redactToolOutput(result.stderr);
    throw serverError(
      'CONTROLLER_QUERY_FAILED',
      'kubectl could not read the controller deployment.',
      'Check the cluster connection, then run malm server logs trial again.',
      stderr ? { stderr } : {},
    );
  }
  try {
    const deployment = controllerDeploymentSchema.parse(JSON.parse(result.stdout));
    const environment = deployment.spec.template.spec.containers.flatMap(
      (container) => container.env ?? [],
    );
    const value = (name: string) => environment.find((entry) => entry.name === name)?.value;
    if (value('CONTROLLER_REHEARSAL') === '1') {
      return 'malm-rehearsal';
    }
    return value('CONTROLLER_NAMESPACE') ?? trialNamespaceDefault;
  } catch {
    throw serverError(
      'CONTROLLER_QUERY_INVALID',
      'kubectl returned controller data this CLI cannot read.',
      'Check the pinned kubectl version in this CLI, then run malm server logs trial again.',
    );
  }
};

/** Every plan Secret the CLI owns, in the trial namespace only. */
const planSecretSelector = 'app.kubernetes.io/managed-by=malm-cli,malm.dev/execution-id';

const buildApiImage = async (run: typeof runProcess, source: string): Promise<void> => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-api-'));
  const output = join(directory, 'artifacts');
  try {
    required(
      await run(
        ['bash', join(source, 'apps/api/scripts/build-local-artifacts.sh'), 'api', output],
        {
          cwd: source,
        },
      ),
      'IMAGE_BUILD_FAILED',
      'Building the API artifact failed.',
      'Check Docker and its Buildx plugin, then run malm server up again to rebuild.',
      { stage: 'build' },
    );
    required(
      await run([
        'docker',
        'build',
        '--file',
        join(source, 'apps/api/Dockerfile'),
        '--tag',
        apiBuildImage,
        join(output, 'api-artifact'),
      ]),
      'IMAGE_BUILD_FAILED',
      'Building the API image failed.',
      'See the reported stderr lines, then repeat malm server up to rebuild.',
      { stage: 'docker_build' },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

/**
 * Tag the build by content, so a re-run that produced a different image passes a
 * different Helm value and the deployment rolls out the rebuilt image.
 */
const imageContentTag = async (
  run: typeof runProcess,
  image: string = apiBuildImage,
): Promise<string> => {
  const inspected = required(
    await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', image]),
    'IMAGE_BUILD_FAILED',
    'The API image was built without an inspectable ID.',
    'Repeat malm server up to rebuild the image.',
    { stage: 'inspect' },
  );
  const imageId = inspected.stdout.trim();
  if (!/^sha256:[a-f0-9]{64}$/u.test(imageId)) {
    throw serverError(
      'IMAGE_BUILD_FAILED',
      'The API image ID was not a content digest.',
      'Repeat malm server up to rebuild the image.',
      { stage: 'inspect' },
    );
  }
  const tag = apiContentTag(imageId);
  required(
    await run(['docker', 'tag', image, `${apiImageRepository}:${tag}`]),
    'IMAGE_BUILD_FAILED',
    'The API image could not be tagged with its content.',
    'Repeat malm server up to rebuild the image.',
    { stage: 'tag' },
  );
  return tag;
};

/** Pull the release API image by digest, which Docker verifies, and tag it by content like a build. */
const pullApiImage = async (run: typeof runProcess, reference: string): Promise<string> => {
  required(
    await run(['docker', 'pull', '--quiet', reference]),
    'SERVER_IMAGE_PULL_FAILED',
    'The API image could not be pulled from ghcr.io.',
    'Check the network connection to ghcr.io and Docker, then run malm server up again.',
    { image: 'malm-api', stage: 'pull' },
  );
  return imageContentTag(run, reference);
};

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

/** What the second install phase adds once the gateway Service has an address. */
type ModelGatewayChartValues = {
  /** The gateway Service ClusterIP the controller calls. */
  address?: string;
  /** Names the provider routes in the config Secret; a change rolls the gateway, which reads the Secret only at startup. */
  configRevision?: string;
};

const chartValues = (options: {
  port: number;
  tag: string;
  modelGateway?: ModelGatewayChartValues;
}): string[] => [
  '--set',
  `image.repository=${apiImageRepository}`,
  '--set',
  `image.tag=${options.tag}`,
  '--set',
  'postgresql.image.repository=mirror.gcr.io/library/postgres',
  '--set',
  'redis.image.repository=mirror.gcr.io/library/redis',
  '--set',
  'api.service.type=NodePort',
  '--set',
  `api.service.nodePort=${String(apiNodePort)}`,
  '--set',
  `api.publicOrigin=${serverOrigin(options.port)}`,
  // RFC 8252 loopback redirect: the browser that finishes an OAuth Connection
  // is on this machine, and the API accepts http here only on the local server.
  '--set',
  `api.connectionOauthRedirectUri=${serverOrigin(options.port)}/v1/connections/oauth/callback`,
  // The key Secret `prepareConnectionKeys` keeps, so writes are enabled. The
  // chart mounts its file; key material never enters Helm values.
  '--set',
  `connections.existingSecret=${connectionKeysSecretName}`,
  ...(options.modelGateway
    ? [
        '--set',
        'modelGateway.enabled=true',
        '--set',
        `modelGateway.modelConfig.existingSecret=${modelConfigSecretName}`,
        '--set',
        `controller.model.ca.existingSecret=${modelGatewayTlsSecretName}`,
        ...(options.modelGateway.address === undefined
          ? []
          : [
              '--set',
              `controller.model.baseUrl=${modelGatewayOrigin(options.modelGateway.address)}`,
              '--set',
              `modelGateway.tls.ipAddresses[0]=${options.modelGateway.address}`,
              // The escaped dot makes `malm.io/gateway-address` one Helm key. It
              // changes the pod template, so the gateway restarts and its init
              // container copies the reissued certificate.
              '--set',
              `modelGateway.podAnnotations.malm\\.io/gateway-address=${options.modelGateway.address}`,
            ]),
        ...(options.modelGateway.configRevision === undefined
          ? []
          : [
              '--set',
              `modelGateway.podAnnotations.malm\\.io/model-config-revision=${options.modelGateway.configRevision}`,
            ]),
      ]
    : []),
  // Every local server sets this, with or without a plan: it allows a Claude plan token
  // in a Secret and the loopback OAuth redirect above. Malm Cloud never does.
  '--set',
  'api.localPlanSecrets=true',
  // No models until the controller is on; `localControllerValues` names them.
  '--set-json',
  'api.executionModels=[]',
];

type ServerAdminIdentity = {
  email: string;
  name: string;
  org: string;
  slug?: string;
};

export const selectServerAdmin = (options: {
  adminEmail?: string | undefined;
  adminName?: string | undefined;
  adminOrg?: string | undefined;
  adminSlug?: string | undefined;
}): ServerAdminIdentity | undefined => {
  const { adminEmail, adminName, adminOrg, adminSlug } = options;
  if (
    adminEmail === undefined &&
    adminName === undefined &&
    adminOrg === undefined &&
    adminSlug === undefined
  ) {
    return undefined;
  }
  if (!adminEmail || !adminName || !adminOrg) {
    throw serverError(
      'INVALID_ARGUMENTS',
      'Creating the first admin needs an email, a name and an organization together.',
      'Run malm server up --admin-email you@example.com --admin-name "Your Name" --admin-org "Your Organization".',
    );
  }
  return {
    email: adminEmail,
    name: adminName,
    org: adminOrg,
    ...(adminSlug ? { slug: adminSlug } : {}),
  };
};

/** The admin command prints one JSON line on stderr when it fails. */
const adminErrorFrom = (stderr: string) => {
  const line = stderr.trim().split('\n').filter(Boolean).at(-1);
  try {
    const parsed = adminErrorSchema.safeParse(JSON.parse(line ?? ''));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

const createAdmin = async (
  run: typeof runProcess,
  target: ToolTarget,
  selected: ServerAdminIdentity,
): Promise<z.infer<typeof adminCreateResultSchema>> => {
  const result = await run([
    ...kubectlContainer(serverNamespace, { target }),
    'exec',
    `deploy/${serverRelease}-api`,
    '--',
    'node',
    'dist/auth/built-in/admin.js',
    'create-admin',
    '--email',
    selected.email,
    '--name',
    selected.name,
    '--org',
    selected.org,
    ...(selected.slug ? ['--slug', selected.slug] : []),
  ]);
  if (result.code !== 0) {
    const stderr = redactToolOutput(result.stderr);
    if (/(?:Cannot find (?:module|package)|MODULE_NOT_FOUND)/u.test(result.stderr)) {
      throw serverError(
        'ADMIN_ENTRY_MISSING',
        'The API image does not contain the built-in admin command.',
        'Add admin to the API build entries, rebuild the image, and run malm server up again. The cluster was left running.',
        stderr ? { stderr } : undefined,
      );
    }
    const failure = adminErrorFrom(result.stderr);
    throw serverError(
      'ADMIN_CREATE_FAILED',
      failure?.message ?? 'Creating the first admin failed.',
      'Inspect the reported admin error, then run malm server up with the same admin options again.',
      {
        ...(failure ? { admin_code: failure.code, admin_message: failure.message } : {}),
        ...(stderr ? { stderr } : {}),
      },
    );
  }
  const line = result.stdout.trim().split('\n').filter(Boolean).at(-1);
  try {
    const parsed = adminCreateResultSchema.safeParse(JSON.parse(line ?? ''));
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Fall through to the stable response error.
  }
  throw serverError(
    'ADMIN_RESPONSE_INVALID',
    'The admin command did not print a set-password link.',
    'Run the admin command again in the API pod; the cluster was left running.',
  );
};

const recordBase = (options: {
  port: number;
  tag?: string | undefined;
  admin: ServerAdminIdentity | undefined;
  existing?: ServerState | undefined;
  extra?: Partial<ServerState>;
}): ServerState => {
  const identity = options.admin ?? options.existing?.admin;
  return {
    schema_version: 2,
    runtime: 'k3d',
    cluster: serverCluster,
    registry: serverRegistry,
    registry_created: options.existing?.registry_created === true,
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
    ...(options.existing?.model_config_secret === undefined
      ? {}
      : { model_config_secret: options.existing.model_config_secret }),
    ...(options.existing?.model_config_secret_created === true
      ? { model_config_secret_created: true }
      : {}),
    ...(options.existing?.model_gateway_address === undefined
      ? {}
      : { model_gateway_address: options.existing.model_gateway_address }),
    ...(options.existing?.pki_created === true ? { pki_created: true } : {}),
    ...(options.existing?.registry_secrets_created === true
      ? { registry_secrets_created: true }
      : {}),
    // Reset reuses the recorded images, so it keeps the digests a successful
    // build recorded; a rerun overwrites them once its own pushes succeed.
    ...(options.existing?.controller_images === undefined
      ? {}
      : { controller_images: options.existing.controller_images }),
    ...(options.existing?.controller_id === undefined
      ? {}
      : { controller_id: options.existing.controller_id }),
    ...(options.existing?.trial_apparmor === undefined
      ? {}
      : { trial_apparmor: options.existing.trial_apparmor }),
    ...(options.existing?.trial_apparmor_warning === undefined
      ? {}
      : { trial_apparmor_warning: options.existing.trial_apparmor_warning }),
    ...options.extra,
  };
};

/**
 * Write a record before the first create, then save the registry ID as soon
 * as it is available. The cluster carries its own ownership label.
 * The record is written with `status: in_progress` and completed once the
 * cluster and kubeconfig exist.
 */
const activateCluster = async (options: {
  run: typeof runProcess;
  socket: string;
  port: number;
  existing: ServerState | undefined;
  clusterExists: boolean;
  registryExists: boolean;
  nodeImage: string;
  /** Absent on a first k3d run: the images are built once the registry exists. */
  tag?: string | undefined;
  admin: ServerAdminIdentity | undefined;
  /** The PKI this run created or reused, before the registry mounts it. */
  pki: string;
}): Promise<ServerState> => {
  const { run, socket, port, existing, clusterExists, registryExists, nodeImage, tag, admin, pki } =
    options;
  const record = recordBase({
    port,
    // A resume before the rebuild keeps the last recorded tag; the fresh build
    // overwrites it with the content tag it inspects.
    tag: tag ?? existing?.image_tag,
    admin,
    existing,
    extra: {
      registry_created: registryExists ? existing?.registry_created === true : true,
      ...(registryExists && existing?.registry_container_id !== undefined
        ? { registry_container_id: existing.registry_container_id }
        : {}),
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
  await writeServerState(record);
  if (!registryExists) {
    // Use a unique destination for the non-secret config so the marker leaves no host artifact.
    const marker = `${registryPkiPaths(pki).config}:/malm-registry-create-${randomUUID()}:ro`;
    const mounts = [...registryContainerMounts(pki), marker];
    required(
      await k3d(
        run,
        [
          'registry',
          'create',
          serverRegistry,
          '--port',
          `127.0.0.1:${String(registryPort)}`,
          ...mounts.flatMap((mount) => ['--volume', mount]),
        ],
        socket,
      ),
      'REGISTRY_CREATE_FAILED',
      'The local image registry could not be created.',
      `Check Docker Desktop and that port ${String(registryPort)} is free, then retry.`,
    );
    record.registry_container_id = await createdRegistryId(run, mounts);
    await writeServerState(record);
  }
  if (!clusterExists) {
    required(
      await k3d(
        run,
        [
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
        ],
        socket,
        [`${registryPkiPaths(pki).registries}:${registriesConfigMount}:ro`],
      ),
      'CLUSTER_CREATE_FAILED',
      'The k3d cluster could not be created.',
      `Check that Docker has enough memory and that ports ${String(port)} and ${String(k3dApiPort)} are free, then retry.`,
    );
  }
  if (!clusterExists || !(await hasServerKubeconfig())) {
    const kubeconfig = required(
      await k3d(run, ['kubeconfig', 'get', serverCluster], socket),
      'KUBECONFIG_GET_FAILED',
      'k3d did not return the cluster kubeconfig.',
      'Delete the cluster with malm server down, then run malm server up again.',
    );
    await writeServerKubeconfig(rewriteKubeconfig(kubeconfig.stdout));
  }
  return record;
};

const assertPortFree = async (
  portInUse: (port: number) => Promise<boolean>,
  role: 'api' | 'k3d-api' | 'registry',
  value: number,
  port: number,
): Promise<void> => {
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

const serverNamespaceExists = async (
  run: typeof runProcess,
  target: ToolTarget,
  namespace: string = serverNamespace,
): Promise<boolean> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'namespace',
      namespace,
      '--ignore-not-found',
      '--output',
      'name',
    ]),
    'NAMESPACE_QUERY_FAILED',
    `kubectl could not check the ${namespace} namespace.`,
    'Check the kubeconfig and the cluster connection, then retry.',
  );
  return result.stdout.trim() !== '';
};

const controllerResumeHint =
  'Check the local release with malm server status and wait for any active Helm operation to finish. If recovery is impossible and you intend to erase the local cluster and its trials, run malm server down, then malm server up.';

/** An activation record survives both a failed upgrade and an interrupted reset. */
const localBootstrapRelease = async (
  run: typeof runProcess,
  target: ToolTarget,
  recordedActivation: boolean,
) => {
  const release = (await listHelmReleases(run, target)).find(
    (entry) => entry.name === serverRelease,
  );
  if (
    recordedActivation &&
    release &&
    release.status !== 'deployed' &&
    release.status !== 'failed'
  ) {
    throw serverError(
      'INSTALL_FAILED',
      `The local release is ${release.status}, so the trial controller cannot be resumed safely.`,
      controllerResumeHint,
      { release_status: release.status, revision: release.revision },
    );
  }
  return release;
};

// Earlier Helm hooks supply their own resources before migration runs.
export const localBootstrapPrerequisites = [
  `deployment/${serverRelease}-postgresql`,
  `service/${serverRelease}-postgresql`,
  `persistentvolumeclaim/${serverRelease}-postgresql`,
  `configmap/${serverRelease}-postgresql-init`,
  `serviceaccount/${serverRelease}`,
  `secret/${serverRelease}-credentials`,
] as const;

const missingBootstrapPrerequisites = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<boolean> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      ...localBootstrapPrerequisites,
      '--ignore-not-found',
      '--output',
      'name',
    ]),
    'INSTALL_FAILED',
    'kubectl could not check the local migration prerequisites.',
    controllerResumeHint,
  );
  return (
    result.stdout.trim().split('\n').filter(Boolean).length < localBootstrapPrerequisites.length
  );
};

const clearFailedInstallMigration = async (run: typeof runProcess, target: ToolTarget) => {
  const name = `${serverRelease}-migrate`;
  const resource = `jobs.batch/${name}`;
  const kubectl = kubectlContainer(serverNamespace, { target });
  const result = required(
    await run([...kubectl, 'get', resource, '--ignore-not-found', '--output', 'json']),
    'INSTALL_FAILED',
    `kubectl could not inspect the install migration Job ${name}.`,
    controllerResumeHint,
  );
  if (!result.stdout.trim()) {
    return;
  }
  let job: z.infer<typeof installMigrationJobSchema>;
  try {
    job = installMigrationJobSchema.parse(JSON.parse(result.stdout));
  } catch {
    throw serverError(
      'INSTALL_FAILED',
      `kubectl returned invalid metadata or status for the install migration Job ${name}.`,
      controllerResumeHint,
    );
  }
  const { metadata, status } = job;
  if (
    metadata.labels?.['app.kubernetes.io/managed-by'] !== 'Helm' ||
    metadata.annotations?.['meta.helm.sh/release-name'] !== serverRelease ||
    metadata.annotations['meta.helm.sh/release-namespace'] !== serverNamespace
  ) {
    throw serverError(
      'INSTALL_FAILED',
      `The install migration Job ${name} is owned by a different release or was created outside Helm.`,
      'Check ownership of the named Job in the malm namespace before retrying malm server up.',
    );
  }
  const conditions = status?.conditions ?? [];
  if (!conditions.some((condition) => condition.type === 'Failed' && condition.status === 'True')) {
    if (
      conditions.some((condition) => condition.type === 'Complete' && condition.status === 'True')
    ) {
      return;
    }
    throw serverError(
      'INSTALL_FAILED',
      `The install migration Job ${name} is still running or has not reached a terminal state.`,
      'Wait for the Job to finish, then run malm server up again.',
    );
  }
  // Helm installs retain this name under --replace. Delete only the object we inspected.
  if (!metadata.deletionTimestamp) {
    required(
      await run(
        [
          ...kubectlContainer(serverNamespace, { target, stdin: true }),
          'delete',
          '--raw',
          `/apis/batch/v1/namespaces/${serverNamespace}/jobs/${name}`,
          '-f',
          '-',
        ],
        {
          input: JSON.stringify({
            apiVersion: 'v1',
            kind: 'DeleteOptions',
            preconditions: { uid: metadata.uid, resourceVersion: metadata.resourceVersion },
            propagationPolicy: 'Foreground',
          }),
        },
      ),
      'INSTALL_FAILED',
      `The failed install migration Job ${name} could not be deleted safely.`,
      'Run malm server up again to recheck the Job.',
    );
  }
  required(
    await run([...kubectl, 'wait', '--for=delete', resource, '--timeout=60s']),
    'INSTALL_FAILED',
    `The failed install migration Job ${name} did not finish deleting.`,
    'Wait for the deletion to finish, then run malm server up again.',
  );
};

/** A bootstrap release may already own base workloads. Kept PVCs and Secrets are excluded. */
export const verifyLocalControllerTeardown = async (
  run: typeof runProcess,
  target: ToolTarget,
  bootstrapReleaseExists = false,
): Promise<void> => {
  const namespaces = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'namespace',
      trialNamespaceDefault,
      'malm-preparation',
      'malm-builder',
      '--ignore-not-found',
      '--output',
      'name',
    ]),
    'NAMESPACE_QUERY_FAILED',
    'kubectl could not check for trial and preparation namespaces left by the local Helm release.',
    controllerResumeHint,
  );
  const workloads = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      ...(bootstrapReleaseExists
        ? ['deployment', `${serverRelease}-controller`, '--ignore-not-found']
        : ['deployment,statefulset,service', '--selector', chartSelector]),
      '--output',
      'name',
    ]),
    'INSTALL_FAILED',
    'kubectl could not check for resources left by the local Helm release.',
    controllerResumeHint,
  );
  const leftovers = `${namespaces.stdout}\n${workloads.stdout}`.trim().split('\n').filter(Boolean);
  if (leftovers.length > 0) {
    const names = leftovers.join(', ');
    throw serverError(
      'INSTALL_FAILED',
      `Local server recovery is blocked by remaining resources: ${names}.`,
      'Wait if teardown is still in progress. For persistent leftovers, ask the cluster operator to verify ownership, save needed data, and remove only the confirmed remnants before retrying. To erase the entire local cluster and its trials, run malm server down, then malm server up.',
      { leftovers: names },
    );
  }
};

const createServerNamespace = async (run: typeof runProcess, target: ToolTarget): Promise<void> => {
  required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'create',
      'namespace',
      serverNamespace,
    ]),
    'NAMESPACE_CREATE_FAILED',
    'The malm namespace could not be created.',
    'Check that the context may create namespaces, then run malm server up again. Nothing was installed.',
  );
};

/** Whether the model configuration Secret exists in the release namespace. */
const modelConfigSecretExists = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<boolean> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'secret',
      modelConfigSecretName,
      '--ignore-not-found',
      '--output',
      'name',
    ]),
    'MODEL_CONFIG_QUERY_FAILED',
    'kubectl could not check the model gateway Secret.',
    'Check the cluster connection, then run malm server up again.',
  );
  return result.stdout.trim() !== '';
};

/**
 * Create the operator Secret through kubectl's stdin, never an argument. `create`
 * rather than `apply`, because client-side apply copies the whole manifest,
 * provider keys included, into the last-applied annotation. A failed call keeps
 * its stderr tail but strips the configuration values first.
 */
const writeModelConfigSecret = async (
  run: typeof runProcess,
  target: ToolTarget,
  config: ModelGatewayConfig,
): Promise<'created' | 'exists'> => {
  const result = await run(
    [...kubectlContainer(serverNamespace, { stdin: true, target }), 'create', '-f', '-'],
    {
      input: modelConfigManifest({
        name: modelConfigSecretName,
        namespace: serverNamespace,
        labels: { [ownershipLabel]: ownershipValue },
        config,
      }),
    },
  );
  if (result.code === 0) {
    return 'created';
  }
  // A Secret created between the preflight read and this call is the existing
  // Secret case; the caller decides whether the record owns it.
  if (/AlreadyExists/u.test(result.stderr)) {
    return 'exists';
  }
  const stderr = redactModelConfig(redactToolOutput(result.stderr), config);
  throw serverError(
    'MODEL_CONFIG_WRITE_FAILED',
    'The model gateway Secret could not be created.',
    'Check that the malm namespace exists and the context may create Secrets, then run malm server up again. Nothing was installed.',
    stderr ? { stderr } : {},
  );
};

/** The config the running gateway loaded; a Secret that is not one is refused, never overwritten. */
const readModelConfigSecret = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<ModelGatewayConfig> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'secret',
      modelConfigSecretName,
      '--output',
      'jsonpath={.data.gateway\\.json}',
    ]),
    'MODEL_CONFIG_QUERY_FAILED',
    'kubectl could not read the model gateway Secret.',
    'Check the cluster connection, then run malm server up again.',
  );
  const text = Buffer.from(result.stdout.trim(), 'base64').toString('utf8');
  const parsed = modelConfigSchema.safeParse(
    (() => {
      try {
        return parseJson(text);
      } catch {
        return null;
      }
    })(),
  );
  if (!parsed.success) {
    throw serverError(
      'MODEL_CONFIG_INVALID',
      'The model gateway Secret does not hold a valid configuration, so its signing key and routes were left untouched.',
      'Run malm server down and then malm server up to create it again.',
    );
  }
  return parsed.data;
};

const routeKey = (route: ModelGatewayConfig['providers'][number]) =>
  `${route.provider}:${route.operation}`;

/** Keep the stored signing key and routes; a key passed now replaces the stored route for its provider. */
const mergeModelConfig = (
  stored: ModelGatewayConfig,
  passed: ModelGatewayConfig,
): ModelGatewayConfig => {
  const replaced = new Set(passed.providers.map(routeKey));
  return {
    signingKey: stored.signingKey,
    providers: [
      ...stored.providers.filter((route) => !replaced.has(routeKey(route))),
      ...passed.providers,
    ],
  };
};

const replaceModelConfigSecret = async (
  run: typeof runProcess,
  target: ToolTarget,
  config: ModelGatewayConfig,
) => {
  const result = await run(
    [...kubectlContainer(serverNamespace, { stdin: true, target }), 'replace', '-f', '-'],
    {
      input: modelConfigManifest({
        name: modelConfigSecretName,
        namespace: serverNamespace,
        labels: { [ownershipLabel]: ownershipValue },
        config,
      }),
    },
  );
  if (result.code !== 0) {
    const stderr = redactModelConfig(redactToolOutput(result.stderr), config);
    throw serverError(
      'MODEL_CONFIG_WRITE_FAILED',
      'The model gateway Secret could not be updated with the provider keys passed to this run.',
      'Check that the context may update Secrets in the malm namespace, then run malm server up again.',
      stderr ? { stderr } : {},
    );
  }
};

/**
 * Create the operator Secret before the gateway is installed, claiming it in the
 * record first so an interrupted run still leaves cleanup the record owns. A
 * Secret that exists without that claim is left untouched and refused.
 */
const prepareModelGateway = async (options: {
  run: typeof runProcess;
  target: ToolTarget;
  record: ServerState;
  config: ModelGatewayConfig;
  namespaceCreated: boolean;
}): Promise<{
  record: ServerState;
  namespaceCreated: boolean;
  secretCreated: boolean;
  config: ModelGatewayConfig;
  configRevision?: string;
}> => {
  const { run, target, config } = options;
  const namespacePresent = await serverNamespaceExists(run, target);
  if (namespacePresent && (await modelConfigSecretExists(run, target))) {
    if (options.record.model_config_secret_created !== true) {
      throw serverError(
        'MODEL_CONFIG_SECRET_EXISTS',
        `A Secret named ${modelConfigSecretName} already exists in namespace ${serverNamespace} but this CLI did not create it.`,
        'Remove it yourself if you no longer need it, then retry. Nothing else was changed, and this command will not overwrite a Secret it does not own.',
      );
    }
    // A re-run keeps the signing key and every provider route the gateway
    // already holds, and adds or replaces the routes for the keys passed now. The
    // API advertises the models of the effective config, so it must be this one.
    const stored = await readModelConfigSecret(run, target);
    const effective = mergeModelConfig(stored, config);
    if (modelConfigRevision(stored) !== modelConfigRevision(effective)) {
      await replaceModelConfigSecret(run, target, effective);
    }
    return {
      record: options.record,
      namespaceCreated: options.namespaceCreated,
      secretCreated: false,
      config: effective,
      configRevision: modelConfigRevision(effective),
    };
  }
  let record = options.record;
  let namespaceCreated = options.namespaceCreated;
  if (!namespacePresent) {
    // The k3d namespace is removed with the cluster, so it is never recorded.
    await createServerNamespace(run, target);
    namespaceCreated = true;
  }
  // The claim is written before the create so an interrupted run leaves cleanup
  // the record owns. `unclaimed` is what to restore when the create fails or
  // finds a Secret this run did not own.
  const unclaimed = record;
  const claimed = record.model_config_secret_created !== true;
  if (claimed) {
    record = {
      ...record,
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
    };
    await writeServerState(record);
  }
  let written: 'created' | 'exists';
  try {
    written = await writeModelConfigSecret(run, target, config);
  } catch (error) {
    // The create failed, so no Secret exists for this run to own. Drop the claim
    // so a later `down` never deletes a Secret this run did not create.
    if (claimed) {
      await writeServerState(unclaimed);
    }
    throw error;
  }
  if (written === 'exists') {
    if (unclaimed.model_config_secret_created !== true) {
      // The Secret appeared after the preflight read and is not ours; drop the
      // claim so a later `down` never deletes it, then refuse as before.
      await writeServerState(unclaimed);
      throw serverError(
        'MODEL_CONFIG_SECRET_EXISTS',
        `A Secret named ${modelConfigSecretName} already exists in namespace ${serverNamespace} but this CLI did not create it.`,
        'Remove it yourself if you no longer need it, then retry. Nothing else was changed, and this command will not overwrite a Secret it does not own.',
      );
    }
    return { record: unclaimed, namespaceCreated, secretCreated: false, config };
  }
  return { record, namespaceCreated, secretCreated: true, config };
};

/**
 * Read the connection key file the cluster already holds. An absent Secret is
 * `undefined`; a Secret whose file the API would reject is refused, because a
 * replacement key would make every stored connection unreadable.
 */
const readConnectionKeysSecret = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<string | undefined> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'secret',
      connectionKeysSecretName,
      '--ignore-not-found',
      '--output',
      'json',
    ]),
    'CONNECTION_KEYS_QUERY_FAILED',
    'kubectl could not check the local connection keys Secret.',
    'Check the cluster connection, then run malm server up again. Nothing was installed.',
  );
  const text = result.stdout.trim();
  if (!text) {
    return undefined;
  }
  const invalid = () =>
    serverError(
      'CONNECTION_KEYS_INVALID',
      `The Secret ${connectionKeysSecretName} in namespace ${serverNamespace} does not hold a connection key file the API can read.`,
      `Restore ${connectionKeysSecretKey} in that Secret from the file the API last used, then run malm server up again. A new key would make every stored connection unreadable, so this command will not replace the file. If no stored connection matters, delete the Secret, and the next malm server up creates a new key.`,
      { secret: connectionKeysSecretName, file: connectionKeysSecretKey },
    );
  let secret: z.infer<typeof kubernetesSecretSchema>;
  try {
    secret = kubernetesSecretSchema.parse(JSON.parse(text));
  } catch {
    throw invalid();
  }
  const encoded = secret.data?.[connectionKeysSecretKey];
  if (encoded === undefined) {
    throw invalid();
  }
  const keyFile = Buffer.from(encoded, 'base64').toString('utf8');
  if (parseConnectionKeyFile(keyFile) === undefined) {
    throw invalid();
  }
  return keyFile;
};

/**
 * Create the connection keys Secret through kubectl's stdin, never an argument.
 * `create` rather than `apply`, because client-side apply copies the whole
 * manifest, key material included, into the last-applied annotation.
 */
const writeConnectionKeysSecret = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<void> => {
  const result = await run(
    [...kubectlContainer(serverNamespace, { stdin: true, target }), 'create', '-f', '-'],
    {
      input: connectionKeysManifest({
        namespace: serverNamespace,
        labels: { [ownershipLabel]: ownershipValue },
        keyFile: createConnectionKeyFile(),
      }),
    },
  );
  if (result.code === 0) {
    return;
  }
  // A Secret created between the read and this call is the reuse case; it still
  // has to hold a key file the API accepts before Helm mounts it.
  if (/AlreadyExists/u.test(result.stderr)) {
    await readConnectionKeysSecret(run, target);
    return;
  }
  const stderr = redactToolOutput(result.stderr);
  throw serverError(
    'CONNECTION_KEYS_WRITE_FAILED',
    'The local connection keys Secret could not be created.',
    'Check that the malm namespace exists and the context may create Secrets, then run malm server up again. Nothing was installed.',
    stderr ? { stderr } : {},
  );
};

/**
 * Keep one connection keys Secret in the release namespace before Helm mounts
 * it into the API and the report publisher. An existing Secret is reused as it
 * is: regenerating the key would make every stored connection unreadable.
 */
const prepareConnectionKeys = async (run: typeof runProcess, target: ToolTarget): Promise<void> => {
  if ((await readConnectionKeysSecret(run, target)) !== undefined) {
    return;
  }
  await writeConnectionKeysSecret(run, target);
};

/**
 * Generate or reuse the registry PKI, then apply its two Secrets through
 * kubectl's stdin. The record claims both before the apply, so an interrupted
 * run still leaves cleanup `down` owns and a Secret that survives a failed apply
 * is deleted by name with `--ignore-not-found`.
 */
const prepareRegistrySecrets = async (options: {
  run: typeof runProcess;
  target: ToolTarget;
  record: ServerState;
  /** The chart's namespace already exists when the model gateway step created it. */
  namespaceCreated: boolean;
}): Promise<ServerState> => {
  const { run, target } = options;
  const { pki } = await ensureServerPki();
  // The files exist now, so claim them before any cluster work: `down` removes
  // the directory, and a failed apply below still leaves the Secrets it may
  // have created owned by the record.
  let record: ServerState = { ...options.record, pki_created: true };
  await writeServerState(record);
  if (!options.namespaceCreated && !(await serverNamespaceExists(run, target))) {
    await createServerNamespace(run, target);
  }
  record = { ...record, registry_secrets_created: true };
  await writeServerState(record);
  const result = await run(
    [...kubectlContainer(serverNamespace, { stdin: true, target }), 'apply', '-f', '-'],
    {
      input: registrySecretsManifest({
        pki,
        namespace: serverNamespace,
        labels: { [ownershipLabel]: ownershipValue },
      }),
    },
  );
  if (result.code !== 0) {
    const stderr = redactToolOutput(redactPem(result.stderr));
    throw serverError(
      'REGISTRY_PKI_FAILED',
      'The registry certificates could not be stored in the cluster.',
      `Check that the ${serverNamespace} namespace exists and the context may create Secrets, then run malm server up again. The certificate files were kept.`,
      stderr ? { stderr } : {},
    );
  }
  return record;
};

/** Read the gateway Service's ClusterIP, which the chart cannot derive. */
const modelGatewayAddress = async (
  run: typeof runProcess,
  target: ToolTarget,
  resumeController: boolean,
): Promise<string> => {
  const result = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'service',
      `${serverRelease}-model-gateway`,
      '--output',
      'jsonpath={.spec.clusterIP}',
    ]),
    'MODEL_GATEWAY_QUERY_FAILED',
    `kubectl could not read the address of service/${serverRelease}-model-gateway in namespace ${serverNamespace}.`,
    resumeController
      ? controllerResumeHint
      : 'Check that the gateway was installed, then run malm server up again. The cluster was left running.',
  );
  // Validate now, before the second Helm phase uses it as the controller origin.
  modelGatewayOrigin(result.stdout);
  return result.stdout.trim();
};

const localTrialAddresses = async (
  run: typeof runProcess,
  target: ToolTarget,
  prepareInPods: boolean,
) => {
  const inspect = async (container: string) => {
    const result = await run([
      'docker',
      'inspect',
      '--format',
      `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
      container,
    ]);
    return trialAddress(result.code, result.stdout, container);
  };
  const apiService = `${serverRelease}-api`;
  const [server, agent, preparationAgent, registry, api, preparationDns] = await Promise.all([
    inspect(serverHost),
    inspect(agentHost),
    inspect(preparationAgentHost),
    inspect(registryHost),
    run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'service',
      apiService,
      '--output',
      'jsonpath={.spec.clusterIP}',
    ]).then((result) => trialAddress(result.code, result.stdout, apiService)),
    // kube-router evaluates egress after DNS Service DNAT, so allow only the
    // ready backend IPs of this Service.
    prepareInPods
      ? run([
          ...kubectlContainer('kube-system', { target }),
          'get',
          'endpointslices.discovery.k8s.io',
          '--selector',
          'kubernetes.io/service-name=kube-dns',
          '--output',
          'jsonpath={range .items[?(@.addressType=="IPv4")]}{range .endpoints[?(@.conditions.ready==true)]}{.addresses[*]}{" "}{end}{end}',
        ]).then((result) => preparationDnsCidrs(result.code, result.stdout))
      : undefined,
  ]);
  return {
    server,
    agent,
    preparationAgent,
    registry,
    api,
    ...(preparationDns ? { preparationDns } : {}),
  };
};

/**
 * Delete the chart-generated gateway TLS Secret so the next upgrade issues a
 * certificate that covers the ClusterIP. The chart keeps an existing Secret on
 * upgrade, so only deleting it makes the SAN take effect. A Secret carrying this
 * release's chart labels is removed; one that does not is refused untouched.
 */
const reissueModelGatewayTls = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<void> => {
  const listed = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'secret',
      '--selector',
      gatewayTlsSelector,
      '--output',
      'name',
    ]),
    'MODEL_GATEWAY_TLS_QUERY_FAILED',
    'kubectl could not check the model gateway TLS Secret.',
    'Check the cluster connection, then run malm server up again. The cluster was left running.',
  );
  const owned = listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .includes(`secret/${modelGatewayTlsSecretName}`);
  if (!owned) {
    const existing = required(
      await run([
        ...kubectlContainer(serverNamespace, { target }),
        'get',
        'secret',
        modelGatewayTlsSecretName,
        '--ignore-not-found',
        '--output',
        'name',
      ]),
      'MODEL_GATEWAY_TLS_QUERY_FAILED',
      'kubectl could not check the model gateway TLS Secret.',
      'Check the cluster connection, then run malm server up again. The cluster was left running.',
    );
    if (existing.stdout.trim() === '') {
      return;
    }
    throw serverError(
      'MODEL_GATEWAY_TLS_NOT_OWNED',
      `${modelGatewayTlsSecretName} exists but does not carry this release's model gateway labels.`,
      'Inspect it; if it is not yours, remove it or supply your own certificate through modelGateway.tls.existingSecret, then run malm server up again. Nothing else was changed.',
    );
  }
  required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'delete',
      'secret',
      '--ignore-not-found',
      modelGatewayTlsSecretName,
    ]),
    'MODEL_GATEWAY_TLS_DELETE_FAILED',
    'The model gateway TLS Secret could not be reissued.',
    'Check the cluster connection, then run malm server up again. The cluster was left running.',
  );
};

/**
 * Delete the Secrets the record says Malm created, by name, plus every labelled
 * Claude plan Secret in the controller's trial namespace. Nothing is inferred
 * from cluster data beyond the plan label. Best effort: a failure is reported
 * as a warning and never blocks removing the cluster.
 */
export const deleteOwnedSecrets = async (
  run: typeof runProcess,
  target: ToolTarget,
  state: ServerState,
  warnings: string[],
): Promise<boolean> => {
  // Every Secret the record can claim belongs in this list.
  const names = [
    ...(state.model_config_secret_created === true
      ? [state.model_config_secret ?? modelConfigSecretName]
      : []),
    ...(state.registry_secrets_created === true
      ? [registryCaSecretName, registryPushSecretName]
      : []),
  ];
  let removed = false;
  if (names.length > 0) {
    const result = await run([
      ...kubectlContainer(serverNamespace, { target }),
      'delete',
      'secret',
      '--ignore-not-found',
      ...names,
    ]);
    if (result.code !== 0) {
      const stderr = redactToolOutput(result.stderr);
      warnings.push(
        `The Secrets ${names.join(', ')} could not be deleted; remove them yourself.${stderr ? ` ${stderr}` : ''}`,
      );
    } else {
      removed = true;
    }
  }
  // Teardown removes the whole install, so every labelled plan Secret goes at
  // once; the per-command sweep is record-based and touches only this machine's
  // executions. They only exist when the model gateway was installed locally,
  // so an ordinary server with neither a recorded gateway Secret nor address
  // skips the lookup.
  const gatewayRecorded =
    state.model_config_secret_created === true || state.model_gateway_address !== undefined;
  let namespace: string | undefined;
  if (gatewayRecorded) {
    try {
      namespace = await controllerNamespace(run, target);
    } catch {
      // Without the controller there are no trial namespaces or plan Secrets.
    }
  }
  if (namespace) {
    const result = await run([
      ...kubectlContainer(namespace, { target }),
      'delete',
      'secret',
      '--selector',
      planSecretSelector,
      '--ignore-not-found',
    ]);
    if (result.code !== 0) {
      const stderr = redactToolOutput(result.stderr);
      warnings.push(
        `Claude plan Secrets in ${namespace} could not be deleted${stderr ? `: ${stderr}` : '.'}`,
      );
    } else {
      removed = true;
    }
  }
  return removed;
};

const installChart = async (
  run: typeof runProcess,
  options: {
    source: string;
    port: number;
    tag: string;
    /** `upgrade` is the second phase, after the gateway Service address is known. */
    phase?: 'replace' | 'upgrade';
    modelGateway?: ModelGatewayChartValues;
    controllerValues?: string[];
  },
): Promise<void> => {
  const values = [...chartValues(options), ...(options.controllerValues ?? [])];
  // The VM behind Docker shares only $HOME, so a package or --source chart is staged under the state directory.
  const chart = join(serverDirectory(), 'chart');
  await rm(chart, { recursive: true, force: true });
  await cp(join(options.source, 'charts/malm'), chart, { recursive: true });
  const command =
    options.phase === 'replace'
      ? ['install', '--replace']
      : options.phase === 'upgrade'
        ? ['upgrade']
        : ['upgrade', '--install'];
  required(
    await run([
      'docker',
      'run',
      '--rm',
      '--network',
      network,
      '--volume',
      `${serverKubeconfigPath()}:${kubeconfigMount}:ro`,
      '--volume',
      `${chart}:/chart:ro`,
      helmImage,
      ...command,
      serverRelease,
      '/chart',
      '--namespace',
      serverNamespace,
      ...(options.phase === 'upgrade' ? [] : ['--create-namespace']),
      '--kubeconfig',
      kubeconfigMount,
      '--kube-context',
      serverContext,
      ...values,
      '--wait',
      '--wait-for-jobs',
      '--timeout',
      '10m',
    ]),
    'INSTALL_FAILED',
    'Installing the Malm chart failed.',
    'See the reported stderr lines, fix the reported resource, then run malm server up again. The cluster was left running.',
  );
};

export const serverUp = (
  ...args: Parameters<typeof installServer>
): ReturnType<typeof installServer> => withServerMutationLock(() => installServer(...args));

/** The caller holds the local server mutation lock, including during reset. */
export const installServer = async (
  raw: z.input<typeof serverUpOptionsSchema>,
  dependencies: {
    run?: typeof runProcess;
    portInUse?: (port: number) => Promise<boolean>;
    cwd?: string;
    progress?: (phase: ServerPhase) => void;
    /** Human stderr lines inside a phase, such as per-image build progress. */
    log?: (message: string) => void;
    /** Reuse an already imported image instead of building one (server reset). */
    imageTag?: string;
    /** The installed CLI package root, where a release bundles `server-images.json`. */
    packageRoot?: string;
    platform?: HostPlatform;
    /** Whether a hidden key prompt may run; the commands pass the human mode. */
    stdinIsTty?: boolean;
    /** Test-only override for the hidden provider key prompt. */
    providerPrompt?: (message: string) => Promise<ProviderKeyAnswer>;
    /** Reset preflights its requested keys before touching an older release. */
    providerKeys?: ModelProviderKeys;
    /** Pause between image import attempts; tests set it to 0. */
    importRetryDelayMs?: number;
    /** Test-only override for the node health wait. */
    sleep?: (ms: number) => Promise<unknown>;
  } = {},
) => {
  const run = dependencies.run ?? runProcess;
  const portInUse = dependencies.portInUse ?? isLoopbackPortInUse;
  const progress = dependencies.progress ?? (() => undefined);
  const log = dependencies.log ?? (() => undefined);
  const platform = dependencies.platform ?? hostPlatform();
  const options = serverUpOptionsSchema.parse(raw);
  if (options.runtime !== undefined && options.runtime !== 'k3d') {
    throw new CliError({
      code: 'RUNTIME_UNSUPPORTED',
      message: 'malm server up supports only the k3d runtime.',
      hint: 'Run `malm server up` without --runtime; it installs the local server on Docker with k3d.',
      exitCode: 2,
    });
  }
  const admin = selectServerAdmin(options);
  progress('preflight');
  const source =
    (await releaseSource(options.source, dependencies.packageRoot)) ??
    (await requireServerSource(options.source, dependencies.cwd));
  const existing = await readServerState();
  const memory = await dockerMemoryBytes(run);
  if (memory < minimumDockerMemoryBytes) {
    throw serverError(
      'LOW_MEMORY',
      `Docker reports ${(memory / 1024 ** 3).toFixed(1)} GiB of memory; the local cluster needs at least 6 GiB.`,
      lowMemoryHint(platform.platform),
      { available_bytes: memory, minimum_bytes: minimumDockerMemoryBytes },
    );
  }
  // A release bundles its image digests; a source checkout builds instead.
  const bundled = dependencies.packageRoot
    ? await readServerImages(dependencies.packageRoot)
    : undefined;
  const released = bundled ? await enginePlatformImages(run, bundled) : undefined;
  const socket = dockerSocketPath(platform.platform);
  // A recorded port wins unless the user names a new one; checks use the same port.
  const port = existing && !options.portExplicit ? existing.port : options.port;
  const clusterExists = await containerExists(run, serverHost);
  if (clusterExists && !(await clusterOwned(run))) {
    throw serverError(
      'CLUSTER_EXISTS',
      'A k3d cluster named malm already exists but this CLI did not create it.',
      'Remove it with Docker (for example docker rm -f k3d-malm-server-0) if you no longer need it, then retry. This command will not delete a cluster it does not own.',
    );
  }
  if (clusterExists) {
    await assertClusterNodesHealthy(run, dependencies.sleep ?? delay);
  }
  const registryExists = await containerExists(run, registryHost);
  if (registryExists && existing?.registry_created !== true) {
    throw serverError(
      'REGISTRY_EXISTS',
      'A k3d registry named malm-registry already exists but this CLI did not create it.',
      'Remove it with Docker (for example docker rm -f k3d-malm-registry) if you no longer need it, then retry. This command will not adopt a registry it does not own.',
    );
  }
  // Without a record this CLI cannot prove it owns the survivors; refuse before the build.
  if ((clusterExists || registryExists) && existing === undefined) {
    throw serverError(
      'SERVER_STATE_INVALID',
      'The local cluster or registry exists but this CLI has no record of it.',
      'Run malm server down, then malm server up.',
    );
  }
  if (registryExists) {
    await assertRegistryIdentity(run, existing);
  }
  // The cluster and the registry hold this CA (the registry reads its mounted
  // certificates only at start), so a record that owns it without the files
  // means the next install would trust a new CA they never see. Refuse before
  // the build and let `down` remove what still uses the old one.
  if ((clusterExists || registryExists) && existing?.pki_created === true) {
    if (!(await serverPkiIsValid())) {
      throw serverError(
        'REGISTRY_PKI_MISSING',
        'The local server record says this CLI created the registry certificate authority, but its files are missing, incomplete or no longer valid.',
        'The cluster or registry still uses the certificate authority that is gone. Run malm server down, then malm server up.',
      );
    }
  }
  if (existing && clusterExists && options.portExplicit && existing.port !== options.port) {
    throw serverError(
      'PORT_MISMATCH',
      `The local cluster already publishes 127.0.0.1:${String(existing.port)}.`,
      'Run malm server down, then malm server up with the new port.',
      { current_port: existing.port, requested_port: options.port },
    );
  }
  if (!clusterExists) {
    await assertPortFree(portInUse, 'api', port, port);
    await assertPortFree(portInUse, 'k3d-api', k3dApiPort, port);
  }
  if (!registryExists) {
    await assertPortFree(portInUse, 'registry', registryPort, port);
  }
  // Read provider keys after preflight, before the long build, so a terminal
  // prompts early and an invalid invocation never prompts at all.
  const providerKeys =
    dependencies.providerKeys ??
    (await readProviderKeys({
      ...(dependencies.stdinIsTty === undefined ? {} : { stdinIsTty: dependencies.stdinIsTty }),
      ...(dependencies.providerPrompt === undefined ? {} : { prompt: dependencies.providerPrompt }),
      claudePlan: options.claudePlan,
      log,
    }));
  const gatewayConfig =
    hasProviderKey(providerKeys) || options.claudePlan
      ? buildModelGatewayConfig(providerKeys)
      : undefined;
  if (clusterExists && gatewayConfig) {
    await requirePreparationPool(run);
  }
  // A keyed install put the trial controller in the release. Reinstalling
  // without a key would fall back to chart defaults, which remove the trials
  // Namespace, so refuse before the build or any Helm call. `trial_apparmor` is
  // the durable activation marker; `controller_id` alone is only identity and
  // never enables the controller.
  if (clusterExists && gatewayConfig === undefined && existing?.trial_apparmor !== undefined) {
    throw serverError(
      'CONTROLLER_RETRY_REQUIRES_MODEL_KEY',
      'The running local cluster already has the trial controller enabled, and no provider key is set.',
      modelKeyRecoveryHint,
    );
  }
  const sealRuntime = gatewayConfig !== undefined;
  if (
    sealRuntime &&
    !released &&
    (dependencies.imageTag === undefined ||
      existing?.controller_images?.runtime_catalog_sha256 === undefined)
  ) {
    await requireLocalRuntimeSource(source);
  }
  // Nodes are fixed at creation, so an AppArmor host always gets the parser-capable image:
  // a keyless cluster can then take keys or a Claude plan later without being recreated.
  const nodeImage =
    !clusterExists && (await dockerHasApparmor(run))
      ? await buildApparmorNodeImage(run, source)
      : k3sImage;
  progress('cluster');
  // The registry serves TLS from its first start, so its certificates are
  // created before `registry create` mounts them.
  const { pki } = await ensureServerPki();
  let tag = dependencies.imageTag;
  let record = await activateCluster({
    run,
    socket,
    port,
    existing,
    clusterExists,
    registryExists,
    nodeImage,
    ...(tag === undefined ? {} : { tag }),
    admin,
    pki: pki.directory,
  });
  const apparmor = gatewayConfig ? await verifyLocalTrialApparmor(run, source) : undefined;
  if (apparmor?.mode === 'local-unavailable') {
    log(apparmor.warning);
  }
  if (
    tag === undefined ||
    (sealRuntime && record.controller_images?.runtime_catalog_sha256 === undefined)
  ) {
    progress('build');
    let images: Awaited<ReturnType<typeof pullControllerImages>>;
    if (released) {
      if (tag === undefined) {
        log('Pull: malm-api…');
        tag = await pullApiImage(run, released.api);
      }
      images = await pullControllerImages({ run, images: released, network, sealRuntime, log });
    } else {
      // The runtime bundle script builds its tool image, the agent image and one reviewer per agent kind.
      const step = trackBuild((tag === undefined ? 1 : 0) + (sealRuntime ? 5 : 0) + 3, log);
      if (tag === undefined) {
        await step('malm-api', 1, () => buildApiImage(run, source));
        tag = await imageContentTag(run);
      }
      images = await buildAndPushControllerImages({ run, source, network, sealRuntime, step });
    }
    if (clusterExists) {
      await refuseActiveExecutionsOnReleaseChange(
        run,
        kubectlContainer(serverNamespace, { target: k3dTarget() }),
        existing,
        images,
      ).catch(async (error: unknown) => {
        // Activation rewrote the record; restore it so a rerun still sees the old release.
        if (existing) {
          await writeServerState(existing);
        }
        throw error;
      });
    }
    // Persist only after the catalog and all images are published.
    record = { ...record, image_tag: tag, controller_images: images };
    await writeServerState(record);
  }
  const target = k3dTarget();
  if (!gatewayConfig && record.model_gateway_address !== undefined) {
    // No key: this run installs no gateway, so an address a previous run recorded
    // no longer describes anything. Dropping it makes a later keyed run reissue
    // the certificate for the address it reads.
    delete record.model_gateway_address;
    await writeServerState(record);
  }
  progress('import');
  await importApiImage(
    run,
    `${apiImageRepository}:${tag}`,
    socket,
    dependencies.importRetryDelayMs,
  );
  progress('install');
  // The address is written before the enabling upgrade and cleared after
  // verified teardown. With only the AppArmor marker left, Helm may report
  // a release from recovery bootstrap even though activation never started.
  const recordedActivation = clusterExists && record.trial_apparmor !== undefined;
  if (recordedActivation && apparmor === undefined) {
    throw serverError(
      'INSTALL_FAILED',
      'The recorded trial controller cannot be resumed without its images.',
      'Run malm server up from a source checkout to build and push the controller images.',
    );
  }
  const retryingBootstrap =
    clusterExists &&
    gatewayConfig !== undefined &&
    existing?.status === 'in_progress' &&
    record.model_gateway_address === undefined;
  const release =
    recordedActivation || retryingBootstrap
      ? await localBootstrapRelease(run, target, recordedActivation)
      : undefined;
  const resumeController =
    recordedActivation && release !== undefined && record.model_gateway_address !== undefined;
  if (!resumeController && (recordedActivation || release?.status === 'failed')) {
    await verifyLocalControllerTeardown(run, target, release !== undefined);
  }
  // Helm treats a failed release as an upgrade. Its migration hook needs resources
  // that a partial install may have failed to create.
  const replaceBootstrap =
    !resumeController &&
    release?.status === 'failed' &&
    (await missingBootstrapPrerequisites(run, target));
  if (recordedActivation && !resumeController && record.model_gateway_address !== undefined) {
    // The bootstrap certificate needs a new SAN even if Kubernetes reuses the old IP.
    delete record.model_gateway_address;
    await writeServerState(record);
  }
  let gatewaySecretCreated = false;
  let namespaceCreated = false;
  let servedConfig = gatewayConfig;
  let configRevision: string | undefined;
  if (gatewayConfig) {
    const prepared = await prepareModelGateway({
      run,
      target,
      record,
      config: gatewayConfig,
      namespaceCreated,
    });
    record = prepared.record;
    namespaceCreated = prepared.namespaceCreated;
    gatewaySecretCreated = prepared.secretCreated;
    servedConfig = prepared.config;
    configRevision = prepared.configRevision;
  }
  // The chart mounts these Secrets (PR d), so they exist before the install.
  // The k3d namespace is removed with the cluster, so it is never recorded.
  record = await prepareRegistrySecrets({ run, target, record, namespaceCreated });
  // The chart mounts this Secret into the API and the report publisher, so it
  // exists before the install. The namespace is there by now: the registry
  // Secrets were applied into it.
  await prepareConnectionKeys(run, target);
  const previousAddress = clusterExists ? record.model_gateway_address : undefined;
  if (!resumeController) {
    if (replaceBootstrap) {
      await clearFailedInstallMigration(run, target);
    }
    await installChart(run, {
      source,
      port,
      tag,
      ...(replaceBootstrap ? { phase: 'replace' } : {}),
      ...(gatewayConfig
        ? {
            modelGateway: {
              ...(previousAddress ? { address: previousAddress } : {}),
              ...(configRevision ? { configRevision } : {}),
            },
          }
        : {}),
    });
  }
  let gatewayAddress: string | undefined;
  let controller: Parameters<typeof localControllerValues>[0]['controller'];
  if (gatewayConfig) {
    // The controller needs the Service's IPv4 ClusterIP, which only exists after
    // the first install, so the second phase pins it as baseUrl and cert SAN.
    gatewayAddress = await modelGatewayAddress(run, target, resumeController);
    const addressChanged = previousAddress !== gatewayAddress;
    if (apparmor) {
      controller = {
        id: record.controller_id ?? randomUUID(),
        apparmor: apparmor.mode,
        addresses: await localTrialAddresses(
          run,
          target,
          record.controller_images?.builder !== undefined,
        ),
      };
    }
    if (gatewaySecretCreated || addressChanged) {
      // The chart keeps the certificate it generated on upgrade, so the SAN only
      // reaches it after the Secret is deleted and the upgrade issues a new one.
      await reissueModelGatewayTls(run, target);
    }
    if (controller) {
      // Persist the owner ID before Helm can create the retained state volume.
      record = {
        ...record,
        controller_id: controller.id,
        trial_apparmor: controller.apparmor,
        model_gateway_address: gatewayAddress,
      };
      if (apparmor?.mode === 'local-unavailable') {
        record.trial_apparmor_warning = apparmor.warning;
      } else {
        delete record.trial_apparmor_warning;
      }
      await writeServerState(record);
    }
  }
  const providerModels = servedConfig?.providers.flatMap((route) => route.allowedModels) ?? [];
  const activation = localControllerValues({
    images: record.controller_images,
    gatewayAddress,
    models: [...new Set([...providerModels, ...(options.claudePlan ? claudePlanModels : [])])],
    reviewModels: providerModels,
    ...(controller ? { controller } : {}),
  });
  if (gatewayAddress) {
    await installChart(run, {
      source,
      port,
      tag,
      phase: 'upgrade',
      modelGateway: { address: gatewayAddress, ...(configRevision ? { configRevision } : {}) },
      controllerValues: activation.values,
    });
    if (record.model_gateway_address !== gatewayAddress) {
      record = { ...record, model_gateway_address: gatewayAddress };
      await writeServerState(record);
    }
  } else if (record.model_gateway_address !== undefined || record.trial_apparmor !== undefined) {
    delete record.model_gateway_address;
    delete record.trial_apparmor;
    delete record.trial_apparmor_warning;
    await writeServerState(record);
  }
  progress('admin');
  const created = admin ? await createAdmin(run, target, admin) : undefined;
  progress('profile');
  await writeServerState({ ...record, status: 'ready' });
  const origin = serverOrigin(port);
  return {
    cluster: serverCluster,
    runtime: 'k3d' as const,
    context: target.context,
    origin,
    port,
    profile: 'local' as const,
    admin:
      created && admin ? { email: admin.email, set_password_url: created.setPasswordUrl } : null,
    warnings: [
      ...(activation.warning ? [activation.warning] : []),
      ...(record.trial_apparmor_warning ? [record.trial_apparmor_warning] : []),
    ],
    next: created
      ? ['Open the set-password link once, then sign in with malm login.']
      : record.admin
        ? [
            'The first admin is already recorded: sign in with malm login. If its creation never finished, run malm server up again with --admin-email, --admin-name and --admin-org.',
          ]
        : [
            'Create the first admin with malm server up --admin-email you@example.com --admin-name "Your Name" --admin-org "Your Organization", then sign in with malm login.',
          ],
  };
};

/**
 * Remove every saved sign-in for the local server origin: the `local` entry and
 * any other profile bound to it. `down` and `reset` invalidate the tokens with
 * the database, so nothing is revoked; the profile lock keeps a refresh in
 * another process from writing a pair back after removal.
 */
export const removeLocalSignIn = async (
  state: ServerState,
): Promise<{ removed: boolean; warning?: string }> => {
  const localName = profileEntryName(state.origin, state.profile);
  const prefix = profileEntryName(state.origin, '');
  try {
    const names = new Set([
      localName,
      ...(await listCredentialProfiles()).filter((name) => name.startsWith(prefix)),
    ]);
    let removed = false;
    for (const name of names) {
      removed =
        (await withCredentialProfileLock(name, () => removeCredentialProfile(name))) || removed;
    }
    return { removed };
  } catch (error) {
    return {
      removed: false,
      warning: `The local profile could not be removed from the credential store: ${
        error instanceof Error ? error.message : 'unknown error'
      }`,
    };
  }
};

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

/**
 * The tags `server up` creates: the build tag and the content tags. A
 * contributor's own `development` builds in the same repositories stay.
 */
const localImageTagPattern = /^[^:]+(?:\/[^:]+)*:(?:local-server|sha-[a-f0-9]{12})$/u;

const listLocalImages = async (run: typeof runProcess): Promise<string[]> => {
  const listed = required(
    await run([
      'docker',
      'image',
      'ls',
      '--format',
      '{{.Repository}}:{{.Tag}}',
      ...localImageRepositories.flatMap((repository) => ['--filter', `reference=${repository}`]),
    ]),
    'IMAGE_DELETE_FAILED',
    'The local server Docker images could not be listed for removal.',
    'Check Docker, then run malm server down --remove-images again.',
  );
  return listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => localImageTagPattern.test(line));
};

/**
 * Delete the images `server up` built, by tag. An image Docker still needs
 * stays and is reported; the totals count only what is gone.
 */
const removeLocalImages = async (
  run: typeof runProcess,
  warnings: string[],
): Promise<{ removed: number; bytes: number }> => {
  const references = await listLocalImages(run);
  if (references.length === 0) {
    return { removed: 0, bytes: 0 };
  }
  const sizes = new Map<string, number>();
  const inspected = await run([
    'docker',
    'image',
    'inspect',
    '--format',
    '{{.Id}} {{.Size}}',
    ...references,
  ]);
  for (const line of inspected.stdout.split('\n')) {
    const [id, size] = line.trim().split(' ');
    if (id && size && /^\d+$/u.test(size)) {
      sizes.set(id, Number(size));
    }
  }
  const result = await run(['docker', 'image', 'rm', ...references]);
  const left = await listLocalImages(run);
  if (result.code !== 0) {
    const detail = redactToolOutput(result.stderr);
    warnings.push(
      `Some Malm images could not be removed${detail ? `: ${detail}` : ''}. Remove them with docker image rm once nothing uses them.`,
    );
  }
  // An image that keeps another tag is untagged, not freed.
  const kept = new Set(
    (await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ...sizes.keys()])).stdout
      .split('\n')
      .map((line) => line.trim()),
  );
  let bytes = 0;
  for (const [id, size] of sizes) {
    if (!kept.has(id)) {
      bytes += size;
    }
  }
  return { removed: references.length - left.length, bytes };
};

const removeServer = async (
  dependencies: {
    run?: typeof runProcess;
    removeImages?: boolean;
  } = {},
) => {
  const run = dependencies.run ?? runProcess;
  const state = await readServerState();
  if (!state) {
    await removeServerFiles();
    const warnings: string[] = [];
    return {
      cluster: serverCluster,
      removed: false,
      profile_removed: false,
      warnings,
      ...(dependencies.removeImages ? { images: await removeLocalImages(run, warnings) } : {}),
    };
  }
  const warnings: string[] = [];
  let removed = false;
  // A partially removed cluster can leave either agent. k3d deletes all
  // members by cluster name, so verify each remaining node before deleting it.
  const clusterNodes: { name: string; owned: boolean }[] = [];
  for (const name of nodeHosts) {
    if (await containerExists(run, name)) {
      clusterNodes.push({ name, owned: (await containerLabel(run, name)) === ownershipValue });
    }
  }
  const foreignNode = clusterNodes.find(({ owned }) => !owned)?.name;
  if (foreignNode && clusterNodes.some(({ owned }) => owned)) {
    throw serverError(
      'CLUSTER_DELETE_FAILED',
      `The local cluster cannot be deleted while ${foreignNode} has a different owner.`,
      'Review the node in Docker before retrying malm server down. The local cluster and its state were preserved.',
    );
  }
  const registryId = state.registry_created ? await registryContainerId(run) : undefined;
  const ownedRegistry = registryId !== undefined && registryId === state.registry_container_id;
  if (clusterNodes.length > 0) {
    if (!foreignNode) {
      // Delete the recorded Secrets by name first; the cluster delete would
      // remove them anyway, but a warning keeps this step non-blocking.
      if (clusterNodes.some(({ name }) => name === serverHost) && (await hasServerKubeconfig())) {
        await deleteOwnedSecrets(run, k3dTarget(), state, warnings);
      }
      required(
        await k3d(run, ['cluster', 'delete', serverCluster], dockerSocketPath()),
        'CLUSTER_DELETE_FAILED',
        'The local cluster could not be deleted.',
        'Check Docker Desktop, then run malm server down again. Nothing else was removed.',
      );
      removed = true;
    } else {
      warnings.push(
        foreignNode === serverHost
          ? `A k3d cluster named ${serverCluster} exists but this CLI did not create it; it was left untouched.`
          : `A k3d agent node named ${foreignNode} exists but this CLI did not create it; it was left untouched.`,
      );
    }
  }
  if (registryId !== undefined) {
    if (ownedRegistry) {
      // Remove by ID so a replacement that takes the name cannot be deleted.
      required(
        await run(['docker', 'rm', '--force', '--volumes', registryId]),
        'REGISTRY_DELETE_FAILED',
        'The local image registry could not be deleted.',
        'Check Docker, then run malm server down again.',
      );
      removed = true;
    } else {
      warnings.push(
        `Registry container ${registryHost} could not be verified against the local record and was left in place. Review it in Docker before removing it manually.`,
      );
    }
  }
  // Retry the network cleanup whenever this CLI's record still exists and no
  // foreign node owns the k3d network name: a failed network or registry
  // delete leaves the cluster gone, so the next run must still remove it.
  if (!foreignNode) {
    await removeOwnedNetwork(run, warnings);
  }
  await removeServerFiles();
  const signIn = await removeLocalSignIn(state);
  if (signIn.warning) {
    warnings.push(signIn.warning);
  }
  return {
    cluster: serverCluster,
    removed,
    profile_removed: signIn.removed,
    warnings,
    ...(dependencies.removeImages ? { images: await removeLocalImages(run, warnings) } : {}),
  };
};
