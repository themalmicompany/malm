import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathExists } from '../../files.ts';
import { serverError } from '../failures.ts';

/** The Docker runtimes Malm supports, and the socket each one leaves on the host. */
export type DockerRuntime = 'docker-desktop' | 'orbstack' | 'colima' | 'engine' | 'environment';

export type DockerSocket = {
  /** The host path compose mounts at /var/run/docker.sock inside the controller. */
  path: string;
  runtime: DockerRuntime;
};

/**
 * Where Docker listens for the chosen runtime. OrbStack and Colima keep their
 * socket under the home directory they share with their VM, so the same path
 * resolves for the daemon; Docker Desktop and Docker Engine answer on
 * /var/run/docker.sock inside their own environment.
 */
const candidates = (home: string): ReadonlyArray<{ path: string; runtime: DockerRuntime }> => [
  { path: join(home, '.orbstack/run/docker.sock'), runtime: 'orbstack' },
  { path: join(home, '.colima/default/docker.sock'), runtime: 'colima' },
  { path: '/var/run/docker.sock', runtime: 'docker-desktop' },
];

const unsupportedHost = (host: string) =>
  serverError(
    'DOCKER_SOCKET_UNSUPPORTED',
    `DOCKER_HOST names ${host}, which has no Unix socket for the local server to mount.`,
    'Point DOCKER_HOST at a unix:// socket, or unset it to use the current Docker Desktop, OrbStack, Colima or Docker Engine install, then run malm server up again.',
  );

/** `DOCKER_HOST` wins; only a Unix socket can be mounted into the controller. */
const socketFromEnvironment = (environment: NodeJS.ProcessEnv): DockerSocket | undefined => {
  const host = environment['DOCKER_HOST']?.trim();
  if (host === undefined || host === '') {
    return undefined;
  }
  const path = host.startsWith('unix://') ? host.slice('unix://'.length) : '';
  if (!path.startsWith('/')) {
    throw unsupportedHost(host);
  }
  return { path, runtime: 'environment' };
};

/**
 * The socket the active Docker context names. It is the daemon `docker compose`
 * itself reaches, so a machine with two runtimes installed still starts trials
 * on the daemon that pulled the images.
 */
const socketFromContext = (contextHost: string | undefined): DockerSocket | undefined => {
  if (contextHost === undefined || !contextHost.startsWith('unix://')) {
    return undefined;
  }
  const path = contextHost.slice('unix://'.length);
  return path.startsWith('/') ? { path, runtime: 'environment' } : undefined;
};

/** A Unix socket is not a regular file, so existence is the whole test. */
const installedRuntime = async (
  home: string,
  exists: (path: string) => Promise<boolean>,
): Promise<DockerSocket | undefined> => {
  for (const candidate of candidates(home)) {
    if (await exists(candidate.path)) {
      return candidate;
    }
  }
  return undefined;
};

/**
 * The socket the controller mounts. DOCKER_HOST wins, because that is the
 * daemon every other Docker command in this shell reaches; otherwise the first
 * installed runtime's socket wins, then Docker's own default.
 */
export const detectDockerSocket = async (
  options: {
    environment?: NodeJS.ProcessEnv;
    home?: string;
    exists?: (path: string) => Promise<boolean>;
    /** The `docker context inspect` host, when the CLI could read it. */
    contextHost?: string | undefined;
  } = {},
): Promise<DockerSocket> => {
  const fromEnvironment = socketFromEnvironment(options.environment ?? process.env);
  if (fromEnvironment !== undefined) {
    return fromEnvironment;
  }
  const fromContext = socketFromContext(options.contextHost);
  if (fromContext !== undefined) {
    return fromContext;
  }
  const installed = await installedRuntime(options.home ?? homedir(), options.exists ?? pathExists);
  // No socket is visible here; the Docker daemon resolves the bind source inside
  // its own environment, where the default path always exists.
  return installed ?? { path: '/var/run/docker.sock', runtime: 'engine' };
};
