import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { detectDockerSocket } from '../../apps/cli/src/server/compose/socket.ts';

const home = '/Users/person';

const detect = (options: {
  environment?: NodeJS.ProcessEnv;
  present?: string[];
}): ReturnType<typeof detectDockerSocket> =>
  detectDockerSocket({
    environment: options.environment ?? {},
    home,
    exists: (path) => Promise.resolve((options.present ?? []).includes(path)),
  });

/** A real Unix socket, which is not a regular file: the default check must still find it. */
const listenOnSocket = async (path: string): Promise<void> => {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });
  sockets.push({ server, path });
};

const sockets: Array<{ server: ReturnType<typeof createServer>; path: string }> = [];

afterAll(async () => {
  await Promise.all(
    sockets.map(async ({ server, path }) => {
      await new Promise((resolve) => {
        server.close(resolve);
      });
      await rm(dirname(path), { recursive: true, force: true });
    }),
  );
});

describe('the Docker socket the controller mounts', () => {
  test('detects an OrbStack socket with the production existence check', async () => {
    // A Unix socket path is limited to ~104 bytes, so keep the temporary root short.
    const directory = await mkdtemp('/tmp/malm-dh-');
    const orbstackHome = join(directory, 'home');
    await mkdir(join(orbstackHome, '.orbstack/run'), { recursive: true });
    await listenOnSocket(join(orbstackHome, '.orbstack/run/docker.sock'));

    await expect(
      detectDockerSocket({ environment: {}, home: orbstackHome }),
    ).resolves.toStrictEqual({
      path: join(orbstackHome, '.orbstack/run/docker.sock'),
      runtime: 'orbstack',
    });
  });

  test('uses OrbStack’s socket when OrbStack is the installed runtime', async () => {
    await expect(
      detect({ present: [join(home, '.orbstack/run/docker.sock')] }),
    ).resolves.toStrictEqual({
      path: join(home, '.orbstack/run/docker.sock'),
      runtime: 'orbstack',
    });
  });

  test('uses Colima’s socket when only Colima is installed', async () => {
    await expect(
      detect({ present: [join(home, '.colima/default/docker.sock')] }),
    ).resolves.toStrictEqual({
      path: join(home, '.colima/default/docker.sock'),
      runtime: 'colima',
    });
  });

  test('falls back to the default socket for Docker Desktop and Docker Engine', async () => {
    await expect(detect({ present: ['/var/run/docker.sock'] })).resolves.toStrictEqual({
      path: '/var/run/docker.sock',
      runtime: 'docker-desktop',
    });
    await expect(detect({ present: [] })).resolves.toStrictEqual({
      path: '/var/run/docker.sock',
      runtime: 'engine',
    });
  });

  test('prefers the socket the active Docker context names', async () => {
    await expect(
      detectDockerSocket({
        environment: {},
        home,
        contextHost: 'unix:///Users/person/.colima/default/docker.sock',
        exists: (path) => Promise.resolve(path === join(home, '.orbstack/run/docker.sock')),
      }),
    ).resolves.toStrictEqual({
      path: '/Users/person/.colima/default/docker.sock',
      runtime: 'environment',
    });
  });

  test('respects DOCKER_HOST over an installed runtime', async () => {
    await expect(
      detect({
        environment: { DOCKER_HOST: 'unix:///run/user/501/docker.sock' },
        present: [join(home, '.orbstack/run/docker.sock')],
      }),
    ).resolves.toStrictEqual({ path: '/run/user/501/docker.sock', runtime: 'environment' });
  });

  test('refuses a Docker host with no Unix socket to mount', async () => {
    await expect(
      detect({ environment: { DOCKER_HOST: 'tcp://127.0.0.1:2375' } }),
    ).rejects.toMatchObject({ code: 'DOCKER_SOCKET_UNSUPPORTED' });
  });
});
