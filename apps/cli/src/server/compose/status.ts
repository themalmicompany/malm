import { runProcess } from '../process.ts';
import type { ComposeServerState } from '../server.schema.ts';
import { readServerState } from '../state.ts';
import { serverStatus as k3dStatus } from '../status.ts';
import type { ServerStatusResult } from '../status.ts';
import { composeStatusSchema, type ComposeStatus } from './compose.schema.ts';
import { composeDirectory } from './project.ts';
import { listComposeServices, probeApi } from './services.ts';
import { dockerControlWarning } from './up.ts';

const recordSummary = (state: ComposeServerState | undefined): Pick<ComposeStatus, 'state'> =>
  state === undefined
    ? { state: { exists: false } }
    : {
        state: {
          exists: true,
          phase: state.status === 'ready' ? 'complete' : 'in_progress',
          port: state.port,
          origin: state.origin,
          profile: state.profile,
        },
      };

const serviceSummary = (
  services: Awaited<ReturnType<typeof listComposeServices>>,
): ComposeStatus['services'] =>
  services.map((service) => ({
    name: service.Name,
    service: service.Service,
    state: service.State,
    health: service.Health ?? null,
    exit_code: service.ExitCode ?? null,
  }));

const apiSnapshot = async (
  origin: string | null,
  probe: (origin: string) => Promise<number>,
): Promise<ComposeStatus['api']> => {
  if (origin === null) {
    return { origin, reachable: false };
  }
  try {
    await probe(origin);
    return { origin, reachable: true };
  } catch {
    // Keep the snapshot; the command reports the code and exits non-zero.
    return { origin, reachable: false, error: 'COMPOSE_API_UNREACHABLE' };
  }
};

/**
 * `malm server status` for a Compose install: the recorded server, the
 * services Docker reports, and whether the API answers.
 */
export const composeStatus = async (
  dependencies: { run?: typeof runProcess; probe?: (origin: string) => Promise<number> } = {},
): Promise<ComposeStatus> => {
  const run = dependencies.run ?? runProcess;
  const record = await readServerState().then((state) =>
    state?.runtime === 'compose' ? state : undefined,
  );
  const services = record === undefined ? [] : await listComposeServices(run);
  return composeStatusSchema.parse({
    runtime: 'compose',
    ...recordSummary(record),
    compose: {
      directory: composeDirectory(),
      running: services.some((service) => service.State === 'running'),
    },
    services: serviceSummary(services),
    api: await apiSnapshot(record?.origin ?? null, dependencies.probe ?? probeApi),
    ...(record === undefined ? {} : { warnings: [dockerControlWarning] }),
  });
};

/**
 * `malm server status` for whichever local server this machine records. An
 * install from before Compose reports the Kubernetes shape it still runs.
 */
export const serverStatus = async (
  dependencies: { run?: typeof runProcess; probe?: (origin: string) => Promise<number> } = {},
): Promise<ComposeStatus | ServerStatusResult> => {
  const state = await readServerState();
  return state?.runtime === 'k3d' ? k3dStatus(dependencies) : composeStatus(dependencies);
};
