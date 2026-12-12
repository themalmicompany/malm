import { parseJson } from '@malm/contracts';
import { createHttpClient } from '@malm/http-client';
import type { z } from 'zod';
import { aiProviderListSchema } from '../ai-providers/ai-providers.schema.ts';
import { readAiProviders } from '../ai-providers/providers.ts';
import { missingProfilesWarning } from './apparmor.ts';
import {
  clusterOwned,
  containerStatus,
  k3dTarget,
  kubectlContainer,
  listHelmReleases,
  required,
  serverCluster,
  serverError,
  serverNamespace,
  serverRelease,
  type ToolTarget,
} from './lifecycle.ts';
import { runProcess } from './process.ts';
import {
  nodeListSchema,
  podListSchema,
  serverStatusSchema,
  type PodList,
  type K3dServerState,
  type ServerStatus,
} from './server.schema.ts';
import { hasServerKubeconfig, readK3dServerState } from './state.ts';

type Readiness = NonNullable<ServerStatus['readiness']>;

const podSummary = (pod: PodList['items'][number]) => {
  const statuses = pod.status?.containerStatuses ?? [];
  const total = pod.spec?.containers.length ?? statuses.length;
  return {
    name: pod.metadata.name,
    ready: `${String(statuses.filter((status) => status.ready).length)}/${String(total)}`,
    phase: pod.status?.phase ?? 'Unknown',
    restarts: statuses.reduce((sum, status) => sum + status.restartCount, 0),
  };
};

const upArgv = ['malm', 'server', 'up'];
const addProviderArgv = ['malm', 'ai-providers', 'add', '<provider>'];

const addPlanArgv = ['malm', 'ai-providers', 'add', 'claude-plan'];

type AiProviderList = z.infer<typeof aiProviderListSchema>;

const adminReadiness = (state: K3dServerState): Readiness['admin_created'] =>
  state.admin ? { ready: true, next: null } : { ready: false, next: upArgv };

const nodeImageReadiness = (state: K3dServerState): Readiness['node_image'] => {
  const trials = state.trial_apparmor !== undefined;
  const image = state.controller_images !== undefined;
  const apparmor = trials ? (state.trial_apparmor === 'required' ? 'ready' : 'n-a') : 'not-ready';
  return {
    image: image ? 'ready' : 'not-ready',
    apparmor,
    // `up` builds the image; AppArmor is checked with the trial controller, which an AI provider enables.
    next: !image ? upArgv : apparmor === 'not-ready' ? addProviderArgv : null,
  };
};

const readinessOf = (state: K3dServerState, providers: AiProviderList): Readiness => {
  const plan = providers.providers.some(
    (item) => item.provider === 'claude-plan' && item.state === 'configured',
  );
  return {
    admin_created: adminReadiness(state),
    trials_enabled:
      state.trial_apparmor !== undefined
        ? { ready: true, reason: null, next: null }
        : { ready: false, reason: 'AI_PROVIDER_MISSING', next: addProviderArgv },
    node_image: nodeImageReadiness(state),
    claude_plan: plan ? { connected: true, next: null } : { connected: false, next: addPlanArgv },
  };
};

/** Readiness and AI providers describe a finished install only. */
const readinessFor = async (
  run: typeof runProcess,
  state: K3dServerState | undefined,
  running: boolean,
) => {
  if (state?.status !== 'ready' || !running) {
    return { readiness: null, ai_providers: null };
  }
  const providers = await readAiProviders(run, state);
  return { readiness: readinessOf(state, providers), ai_providers: providers };
};

const probeApi = async (origin: string): Promise<number> => {
  const response = await createHttpClient(origin)('/v1/public/oauth-client', { timeoutMs: 5000 });
  response.body.destroy();
  return response.status;
};

const clusterSnapshot = async (
  run: typeof runProcess,
  state: K3dServerState | undefined,
): Promise<ServerStatus['cluster']> => {
  let status: string | undefined;
  try {
    status = await containerStatus(run, `k3d-${serverCluster}-server-0`);
  } catch (error) {
    // Without a record there is nothing to report, even when Docker is unavailable.
    if (state) {
      throw error;
    }
    status = undefined;
  }
  const exists = status !== undefined;
  const owned = exists ? await clusterOwned(run) : false;
  return { exists, owned, running: status === 'running' && owned };
};

const listPods = async (
  run: typeof runProcess,
  target: ToolTarget,
): Promise<ServerStatus['pods']> => {
  const listed = required(
    await run([
      ...kubectlContainer(serverNamespace, { target }),
      'get',
      'pods',
      '--output',
      'json',
    ]),
    'PODS_STATUS_FAILED',
    'kubectl could not list the local Malm pods.',
    'Check the cluster connection, then run malm server status again.',
  );
  try {
    return podListSchema
      .parse(parseJson(listed.stdout))
      .items.map(podSummary)
      .sort((left, right) => left.name.localeCompare(right.name));
  } catch {
    throw serverError(
      'PODS_STATUS_INVALID',
      'kubectl returned pod data this CLI cannot read.',
      'Check the pinned kubectl version in this CLI, then run malm server status again.',
    );
  }
};

const workloadSnapshot = async (
  run: typeof runProcess,
  running: boolean,
): Promise<Pick<ServerStatus, 'release' | 'pods'>> => {
  if (!running || !(await hasServerKubeconfig())) {
    return { release: null, pods: [] };
  }
  const target = k3dTarget();
  const releases = await listHelmReleases(run, target);
  const selected = releases.find((entry) => entry.name === serverRelease);
  return {
    release: selected
      ? { name: selected.name, status: selected.status, revision: selected.revision }
      : null,
    pods: await listPods(run, target),
  };
};

const pressureTypes = new Set(['DiskPressure', 'MemoryPressure']);

/** The free disk the node sees under the kubelet's data, or undefined when `df` cannot be read. */
const freeDockerDisk = async (run: typeof runProcess): Promise<string | undefined> => {
  const df = await run([
    'docker',
    'exec',
    `k3d-${serverCluster}-server-0`,
    'df',
    '-Pk',
    '/var/lib/kubelet',
  ]).catch(() => undefined);
  if (df?.code !== 0) {
    return undefined;
  }
  const freeKiB = Number(df.stdout.trim().split('\n').at(-1)?.split(/\s+/u)[3]);
  return Number.isFinite(freeKiB) ? `${(freeKiB / 1024 / 1024).toFixed(1)} GiB` : undefined;
};

/** One warning per node condition that makes Kubernetes evict pods. */
const nodePressureWarnings = async (
  run: typeof runProcess,
  running: boolean,
): Promise<string[]> => {
  if (!running || !(await hasServerKubeconfig())) {
    return [];
  }
  const listed = required(
    await run([
      ...kubectlContainer(serverNamespace, { target: k3dTarget() }),
      'get',
      'nodes',
      '--output',
      'json',
    ]),
    'NODES_STATUS_FAILED',
    'kubectl could not list the local Malm nodes.',
    'Check the cluster connection, then run malm server status again.',
  );
  try {
    const pressured = nodeListSchema
      .parse(parseJson(listed.stdout))
      .items.flatMap((node) =>
        (node.status?.conditions ?? [])
          .filter(({ type, status }) => pressureTypes.has(type) && status === 'True')
          .map(({ type }) => ({ node: node.metadata.name, type })),
      );
    const free = pressured.some(({ type }) => type === 'DiskPressure')
      ? await freeDockerDisk(run)
      : undefined;
    return pressured.map(({ node, type }) => {
      const head = `Node ${node} reports ${type}, so Kubernetes may evict Malm pods.`;
      const advice =
        type === 'DiskPressure'
          ? `${free ? ` Free Docker disk: ${free}.` : ''} Free space with docker image prune and docker builder prune (neither deletes Malm data)`
          : ' Free memory on the Docker host';
      return `${head}${advice}, then run malm server up to restore any evicted pod.`;
    });
  } catch {
    throw serverError(
      'NODES_STATUS_INVALID',
      'kubectl returned node data this CLI cannot read.',
      'Check the pinned kubectl version in this CLI, then run malm server status again.',
    );
  }
};

const warningsOf = async (
  run: typeof runProcess,
  state: K3dServerState | undefined,
  running: boolean,
): Promise<Pick<ServerStatus, 'warnings'>> => {
  const warnings = [
    ...(state?.trial_apparmor_warning ? [state.trial_apparmor_warning] : []),
    ...(running && state?.trial_apparmor === 'required'
      ? await missingProfilesWarning(run, `k3d-${serverCluster}-server-0`)
      : []),
    ...(await nodePressureWarnings(run, running)),
  ];
  return warnings.length ? { warnings } : {};
};

/** Probe the API only when its release is running and the record names an origin. */
const apiSnapshot = async (
  probe: (origin: string) => Promise<number>,
  origin: string | null,
  live: boolean,
): Promise<ServerStatus['api']> => {
  if (!live || origin === null) {
    return { origin, reachable: false };
  }
  try {
    await probe(origin);
    return { origin, reachable: true };
  } catch {
    // Keep the snapshot; the command reports the code and exits non-zero.
    return { origin, reachable: false, error: 'API_UNREACHABLE' };
  }
};

const recordSummary = (
  state: K3dServerState | undefined,
): Pick<ServerStatus, 'runtime' | 'state'> => {
  if (!state) {
    return { runtime: null, state: { exists: false } };
  }
  return {
    runtime: state.runtime,
    state: {
      exists: true,
      phase: state.status === 'ready' ? 'complete' : 'in_progress',
      port: state.port,
      origin: state.origin,
      profile: state.profile,
    },
  };
};

/** The stable JSON result of `malm server status`, with what `malm ai-providers list` reads. */
export const serverStatusResultSchema = serverStatusSchema.extend({
  ai_providers: aiProviderListSchema.nullable(),
});
export type ServerStatusResult = z.infer<typeof serverStatusResultSchema>;

/** `malm server status`: a read-only snapshot built from the recorded runtime's tools. */
export const serverStatus = async (
  dependencies: {
    run?: typeof runProcess;
    probe?: (origin: string) => Promise<number>;
  } = {},
): Promise<ServerStatusResult> => {
  const run = dependencies.run ?? runProcess;
  const state = await readK3dServerState();
  const cluster = await clusterSnapshot(run, state);
  const workload = await workloadSnapshot(run, cluster.running);
  const api = await apiSnapshot(
    dependencies.probe ?? probeApi,
    state?.origin ?? null,
    cluster.running && workload.release !== null,
  );
  return serverStatusResultSchema.parse({
    ...recordSummary(state),
    ...(await warningsOf(run, state, cluster.running)),
    cluster,
    ...workload,
    api,
    // Provider reads need the release, so a cluster without one reports none.
    ...(await readinessFor(run, state, cluster.running && workload.release !== null)),
  });
};
