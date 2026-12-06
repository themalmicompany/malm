/** The host facts the local server branches on; injectable so Linux is testable on macOS. */
export type HostPlatform = {
  platform: NodeJS.Platform;
};

export const hostPlatform = (): HostPlatform => ({
  platform: process.platform,
});

/**
 * The default Docker socket, overridden on Linux by a rootless or Engine `DOCKER_HOST`.
 * On macOS the bind source resolves inside Docker's VM, where only the default socket exists.
 */
export const dockerSocketPath = (
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
): string => {
  if (platform !== 'linux') {
    return '/var/run/docker.sock';
  }
  const host = environment['DOCKER_HOST'];
  const path = host?.startsWith('unix://') ? host.slice('unix://'.length) : '';
  return path.startsWith('/') ? path : '/var/run/docker.sock';
};

/** The 6 GiB Docker limit is a Docker Desktop setting; on Linux it is host memory. */
export const lowMemoryHint = (platform: NodeJS.Platform): string =>
  platform === 'darwin'
    ? 'In Docker Desktop, open Settings, Resources, and set Memory to 6 GiB or more (8 GiB recommended), then retry.'
    : 'The local cluster needs at least 6 GiB of host memory. Free memory or run on a larger machine, then retry.';
