import { describe, expect, test } from 'vitest';
import { pathExists } from '../../apps/cli/src/files.ts';
import { serverDown } from '../../apps/cli/src/server/compose/down.ts';
import { composeEnvFile, composeFile } from '../../apps/cli/src/server/compose/project.ts';
import { serverUp } from '../../apps/cli/src/server/compose/up.ts';
import { serverStatePath, writeServerState } from '../../apps/cli/src/server/state.ts';
import {
  adminLine,
  dockerInfo,
  packageRoot,
  releaseDigests,
  runner,
  useComposeEnvironment,
} from './compose.fixture.ts';

useComposeEnvironment();

const respond =
  () =>
  (argv: string[]): { code?: number; stdout?: string; stderr?: string } =>
    dockerInfo(argv) ?? (argv.join(' ').includes('create-admin') ? { stdout: adminLine } : {});

const installed = () =>
  serverUp(
    {},
    {
      run: runner(respond()).run,
      probe: () => Promise.resolve(200),
      portInUse: () => Promise.resolve(false),
      socket: { path: '/var/run/docker.sock', runtime: 'engine' },
      packageRoot,
      sleep: () => Promise.resolve(),
    },
  );

const imageRmCalls = (calls: string[][]) =>
  calls.filter((argv) => argv.slice(0, 3).join(' ') === 'docker image rm');

describe('server down on Docker Compose', () => {
  test('stops the project with its volumes and removes the recorded files', async () => {
    await installed();
    const { calls, run } = runner(() => ({}));
    const result = await serverDown({}, { run });

    expect(calls).toHaveLength(1);
    const stopped = calls[0] ?? [];
    expect(stopped.slice(0, 2)).toStrictEqual(['docker', 'compose']);
    expect(stopped).toContain('down');
    expect(stopped).toContain('--volumes');
    expect(stopped).toContain('--remove-orphans');
    expect(result).toMatchObject({ runtime: 'compose', removed: true, profile_removed: true });
    expect(await pathExists(serverStatePath())).toBe(false);
    expect(await pathExists(composeFile())).toBe(false);
    expect(await pathExists(composeEnvFile())).toBe(false);
  });

  test('deletes the recorded Malm images and counts only what is gone', async () => {
    await installed();
    const { calls, run } = runner((argv) =>
      argv.slice(0, 3).join(' ') === 'docker image inspect'
        ? { stdout: '1000000000\n' }
        : argv.slice(0, 3).join(' ') === 'docker image rm' &&
            argv.at(-1) === releaseDigests.controller
          ? { code: 1, stderr: 'image is being used by a running container' }
          : {},
    );
    const result = await serverDown({ removeImages: true }, { run });

    expect(imageRmCalls(calls).map((argv) => argv.at(-1))).toStrictEqual([
      releaseDigests.api,
      releaseDigests.controller,
      releaseDigests.compute,
    ]);
    expect(result).toMatchObject({
      images: { removed: 2, bytes: 2_000_000_000 },
      warnings: [expect.stringContaining('being used')],
    });
  });

  test('reports nothing to remove when this machine records no server', async () => {
    const { run } = runner(() => ({}));
    const result = await serverDown({}, { run });
    expect(result).toMatchObject({ runtime: 'compose', removed: false });
  });

  test('stops a project whose values file is gone', async () => {
    await installed();
    const { rm } = await import('node:fs/promises');
    await rm(composeEnvFile());
    const { calls, run } = runner(() => ({}));
    await serverDown({}, { run });

    const stopped = calls[0] ?? [];
    expect(stopped).toContain('down');
    expect(stopped).not.toContain('--env-file');
  });

  test('removes the Kubernetes install an older version left behind', async () => {
    await writeServerState({
      schema_version: 2,
      runtime: 'k3d',
      cluster: 'malm',
      registry: 'malm-registry',
      registry_created: false,
      status: 'in_progress',
      port: 3100,
      origin: 'http://127.0.0.1:3100',
      profile: 'local',
    });
    const { calls, run } = runner((argv) =>
      argv.slice(0, 2).join(' ') === 'docker network'
        ? { code: 1, stderr: 'Error response from daemon: network k3d-malm not found' }
        : argv[0] === 'docker' && argv[1] === 'inspect'
          ? { code: 1, stderr: `Error: No such container: ${argv.at(-1) ?? ''}` }
          : {},
    );
    const result = await serverDown({}, { run });

    expect(result.runtime).toBe('k3d');
    expect(calls.some((argv) => argv.join(' ').includes('k3d-malm-server-0'))).toBe(true);
    expect(await pathExists(serverStatePath())).toBe(false);
  });
});
