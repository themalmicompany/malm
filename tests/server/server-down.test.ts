import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathExists } from '../../apps/cli/src/files.ts';
import { describe, expect, test, vi } from 'vitest';
import { serverDown } from '../../apps/cli/src/server/lifecycle.ts';
import { serverStateSchema } from '../../apps/cli/src/server/server.schema.ts';
import {
  serverKubeconfigPath,
  serverStatePath,
  writeServerState,
} from '../../apps/cli/src/server/state.ts';
import { serverPkiDirectory } from '../../apps/cli/src/server/pki.ts';
import { profileEntryName } from '../../apps/cli/src/api-client/account.ts';

import {
  useServerEnvironment,
  kubeconfig,
  registryId,
  replacementRegistryId,
  runner,
  inspectContainer,
  absentContainer,
  runningServer,
  seedState,
  seedKubeconfig,
  k3dCommand,
  serverInspection,
  serverOwnership,
  agentInspection,
  agentOwnership,
  preparationAgentInspection,
  preparationAgentOwnership,
  ownedNodeInspections,
  registryInspection,
  networkInspection,
  networkRemoval,
  networkSnapshot,
} from './server.fixture.ts';

const boundary = vi.hoisted(() => ({
  remove: vi.fn(),
  list: vi.fn<() => Promise<string[]>>(() => Promise.resolve([])),
}));
vi.mock('../../apps/cli/src/credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: boundary.list,
}));

useServerEnvironment();

describe('server down', () => {
  test.each([
    ['server existence', [serverInspection], { code: 1, stderr: 'Cannot connect to Docker' }],
    ['server ownership', [serverInspection, serverOwnership], { code: 1, stderr: 'client error' }],
    [
      'agent existence',
      [serverInspection, agentInspection],
      { code: 1, stderr: 'permission denied' },
    ],
    [
      'agent ownership',
      [serverInspection, agentInspection, agentOwnership],
      { code: 1, stderr: 'client error' },
    ],
    [
      'registry inspection',
      [...ownedNodeInspections, registryInspection],
      { code: 1, stderr: 'Cannot connect to Docker' },
    ],
    [
      'registry ID validation',
      [...ownedNodeInspections, registryInspection],
      { stdout: 'invalid ID' },
    ],
  ])(
    'preserves local state and issues no deletes on %s failure',
    async (_label, inspections, failure) => {
      await seedState();
      await seedKubeconfig();
      await mkdir(serverPkiDirectory(), { recursive: true });
      const state = serverStateSchema.parse(JSON.parse(await readFile(serverStatePath(), 'utf8')));
      await writeServerState({ ...state, registry_secrets_created: true });
      const record = await readFile(serverStatePath(), 'utf8');
      const { calls, run } = runner((argv) => {
        if (argv.join(' ') === inspections.at(-1)?.join(' ')) {
          return failure;
        }
        if (inspections[1] === agentInspection && argv.at(-1) === 'k3d-malm-server-0') {
          return absentContainer(argv);
        }
        return runningServer(argv);
      });

      await expect(serverDown({ run })).rejects.toMatchObject({ code: 'DOCKER_UNAVAILABLE' });
      expect(calls).toStrictEqual(inspections);
      expect(await readFile(serverStatePath(), 'utf8')).toBe(record);
      expect(await readFile(serverKubeconfigPath(), 'utf8')).toBe(kubeconfig);
      expect(await pathExists(serverPkiDirectory())).toBe(true);
      expect(boundary.remove).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['a replacement registry with the same name', replacementRegistryId, true],
    ['a registry whose ID was never recorded', registryId, false],
  ])('leaves %s untouched', async (_description, id, hasRecordedId) => {
    await seedState();
    if (!hasRecordedId) {
      const state = serverStateSchema.parse(JSON.parse(await readFile(serverStatePath(), 'utf8')));
      delete state.registry_container_id;
      await writeServerState(state);
    }
    const { calls, run } = runner((argv) =>
      argv[1] === 'inspect' && argv.at(-1) === 'k3d-malm-registry'
        ? { stdout: id }
        : absentContainer(argv),
    );

    const result = await serverDown({ run });

    expect(result.removed).toBe(false);
    expect(result.warnings[0]).toContain('k3d-malm-registry');
    expect(calls).toStrictEqual([
      serverInspection,
      agentInspection,
      preparationAgentInspection,
      registryInspection,
      networkInspection,
    ]);
  });

  test.each([
    ['CLUSTER_DELETE_FAILED', [k3dCommand(['cluster', 'delete', 'malm'])]],
    [
      'REGISTRY_DELETE_FAILED',
      [
        k3dCommand(['cluster', 'delete', 'malm']),
        ['docker', 'rm', '--force', '--volumes', registryId],
      ],
    ],
  ])('stops teardown and preserves local state on %s', async (code, deletions) => {
    await seedState();
    await seedKubeconfig();
    await mkdir(serverPkiDirectory(), { recursive: true });
    const record = await readFile(serverStatePath(), 'utf8');
    const { calls, run } = runner((argv) =>
      argv.join(' ') === deletions.at(-1)?.join(' ')
        ? { code: 1, stderr: 'Docker refused deletion' }
        : runningServer(argv),
    );

    await expect(serverDown({ run })).rejects.toMatchObject({ code });
    expect(calls).toStrictEqual([...ownedNodeInspections, registryInspection, ...deletions]);
    expect(await readFile(serverStatePath(), 'utf8')).toBe(record);
    expect(await readFile(serverKubeconfigPath(), 'utf8')).toBe(kubeconfig);
    expect(await pathExists(serverPkiDirectory())).toBe(true);
    expect(boundary.remove).not.toHaveBeenCalled();
  });

  test('deletes the cluster, registry, kubeconfig and local profile', async () => {
    await seedState();
    await writeFile(serverKubeconfigPath(), kubeconfig, { mode: 0o600 });
    boundary.remove.mockResolvedValue(true);
    const { calls, run } = runner(runningServer);
    const result = await serverDown({ run });
    expect(calls).toStrictEqual([
      ...ownedNodeInspections,
      registryInspection,
      k3dCommand(['cluster', 'delete', 'malm']),
      ['docker', 'rm', '--force', '--volumes', registryId],
      networkInspection,
      networkRemoval,
    ]);
    expect(result).toStrictEqual({
      cluster: 'malm',
      removed: true,
      profile_removed: true,
      warnings: [],
    });
    expect(boundary.remove).toHaveBeenCalledWith(
      profileEntryName('http://127.0.0.1:3100', 'local'),
    );
    await expect(stat(serverKubeconfigPath())).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(serverStatePath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test.each([
    ['everything goes', 0, '', 2, 2000000000, []],
    [
      'Docker keeps one tag',
      1,
      'Error: image is in use',
      1,
      0,
      [
        'Some Malm images could not be removed: Error: image is in use. Remove them with docker image rm once nothing uses them.',
      ],
    ],
  ])(
    'with --remove-images, removes only the tags server up built when %s',
    async (_description, rmCode, rmStderr, removed, bytes, warnings) => {
      await seedState();
      boundary.remove.mockResolvedValue(true);
      let listings = 0;
      const { calls, run } = runner((argv) => {
        if (argv[1] === 'image' && argv[2] === 'ls') {
          listings += 1;
          // The contributor's :development tag is never listed for removal.
          return {
            stdout:
              listings === 1
                ? 'malm/api:local-server\nmalm/api:sha-aaaaaaaaaaaa\nmalm/api:development\nmalm/controller:<none>\n'
                : rmCode === 0
                  ? 'malm/api:development\n'
                  : 'malm/api:sha-aaaaaaaaaaaa\nmalm/api:development\n',
          };
        }
        if (argv[1] === 'image' && argv[2] === 'inspect' && argv.includes('{{.Id}} {{.Size}}')) {
          return { stdout: 'sha256:aa 2000000000\nsha256:aa 2000000000\n' };
        }
        if (argv[1] === 'image' && argv[2] === 'inspect') {
          return { stdout: rmCode === 0 ? '' : 'sha256:aa\n' };
        }
        if (argv[1] === 'image' && argv[2] === 'rm') {
          return { code: rmCode, stderr: rmStderr };
        }
        return runningServer(argv);
      });
      const result = await serverDown({ run, removeImages: true });
      expect(calls.filter((argv) => argv[1] === 'image' && argv[2] === 'rm')).toStrictEqual([
        ['docker', 'image', 'rm', 'malm/api:local-server', 'malm/api:sha-aaaaaaaaaaaa'],
      ]);
      expect(result.images).toStrictEqual({ removed, bytes });
      expect(result.warnings).toStrictEqual(warnings);
    },
  );

  test.each([
    [
      'another owner',
      'another',
      0,
      'The Docker network k3d-malm is not owned by k3d; it was left untouched.',
    ],
    [
      'attached containers',
      'k3d',
      2,
      'The Docker network k3d-malm still has 2 attached containers; it was left untouched.',
    ],
  ])('leaves a network with %s and warns', async (_label, app, containers, warning) => {
    await seedState();
    const { calls, run } = runner((argv) =>
      argv[0] === 'docker' && argv[1] === 'network' && argv[2] === 'inspect'
        ? networkSnapshot(app, containers)
        : runningServer(argv),
    );

    const result = await serverDown({ run });

    expect(result.warnings).toStrictEqual([warning]);
    expect(calls).toStrictEqual([
      ...ownedNodeInspections,
      registryInspection,
      k3dCommand(['cluster', 'delete', 'malm']),
      ['docker', 'rm', '--force', '--volumes', registryId],
      networkInspection,
    ]);
  });

  test('removes every saved sign-in bound to the local origin and no other origin', async () => {
    await seedState();
    await writeFile(serverKubeconfigPath(), kubeconfig, { mode: 0o600 });
    const local = profileEntryName('http://127.0.0.1:3100', 'local');
    const team = profileEntryName('http://127.0.0.1:3100', 'team');
    const hosted = profileEntryName('https://api.malmhq.com', 'team');
    boundary.list.mockResolvedValue([hosted, local, team]);
    boundary.remove.mockResolvedValue(true);
    const { run } = runner(runningServer);
    expect((await serverDown({ run })).profile_removed).toBe(true);
    expect(boundary.remove.mock.calls).toStrictEqual([[local], [team]]);
  });

  test('removes the local profile while holding its credential lock', async () => {
    await seedState();
    await writeFile(serverKubeconfigPath(), kubeconfig, { mode: 0o600 });
    const name = profileEntryName('http://127.0.0.1:3100', 'local');
    const lock = join(
      process.env['MALM_HOME'] ?? '',
      'credentials',
      `${createHash('sha256').update(name).digest('hex')}.refresh.lock`,
    );
    let lockedDuringRemoval = false;
    boundary.remove.mockImplementation(() => {
      lockedDuringRemoval = existsSync(lock);
      return Promise.resolve(true);
    });
    const { run } = runner(runningServer);

    expect((await serverDown({ run })).profile_removed).toBe(true);
    expect(lockedDuringRemoval).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  test('succeeds when nothing is present and touches no other cluster', async () => {
    const { calls, run } = runner();
    expect(await serverDown({ run })).toStrictEqual({
      cluster: 'malm',
      removed: false,
      profile_removed: false,
      warnings: [],
    });
    expect(calls).toStrictEqual([]);
    expect(boundary.remove).not.toHaveBeenCalled();
  });

  test('finishes local cleanup when the cluster is already gone', async () => {
    await seedState();
    const { calls, run } = runner(absentContainer);
    expect(await serverDown({ run })).toStrictEqual({
      cluster: 'malm',
      removed: false,
      profile_removed: false,
      warnings: [],
    });
    expect(calls).toStrictEqual([
      serverInspection,
      agentInspection,
      preparationAgentInspection,
      registryInspection,
      networkInspection,
    ]);
    await expect(stat(serverStatePath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('a re-run after a network delete failure keeps the record and then removes the network', async () => {
    await seedState();
    const record = await readFile(serverStatePath(), 'utf8');
    const first = runner((argv) =>
      argv.join(' ') === networkRemoval.join(' ')
        ? { code: 1, stderr: 'Docker refused deletion' }
        : runningServer(argv),
    );

    await expect(serverDown({ run: first.run })).rejects.toMatchObject({
      code: 'NETWORK_DELETE_FAILED',
    });
    expect(first.calls).toStrictEqual([
      ...ownedNodeInspections,
      registryInspection,
      k3dCommand(['cluster', 'delete', 'malm']),
      ['docker', 'rm', '--force', '--volumes', registryId],
      networkInspection,
      networkRemoval,
    ]);
    expect(await readFile(serverStatePath(), 'utf8')).toBe(record);

    // The cluster and registry are gone; only the leftover network remains.
    const second = runner((argv) =>
      argv[0] === 'docker' && argv[1] === 'network' && argv[2] === 'inspect'
        ? networkSnapshot('k3d', 0)
        : absentContainer(argv),
    );
    expect(await serverDown({ run: second.run })).toStrictEqual({
      cluster: 'malm',
      removed: false,
      profile_removed: false,
      warnings: [],
    });
    expect(second.calls).toStrictEqual([
      serverInspection,
      agentInspection,
      preparationAgentInspection,
      registryInspection,
      networkInspection,
      networkRemoval,
    ]);
    await expect(stat(serverStatePath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('a re-run after a registry delete failure removes the registry and then the network', async () => {
    await seedState();
    const record = await readFile(serverStatePath(), 'utf8');
    const registryRemoval = ['docker', 'rm', '--force', '--volumes', registryId];
    const first = runner((argv) =>
      argv.join(' ') === registryRemoval.join(' ')
        ? { code: 1, stderr: 'Docker refused deletion' }
        : runningServer(argv),
    );

    await expect(serverDown({ run: first.run })).rejects.toMatchObject({
      code: 'REGISTRY_DELETE_FAILED',
    });
    // The network is not touched while the registry still holds it.
    expect(first.calls).toStrictEqual([
      ...ownedNodeInspections,
      registryInspection,
      k3dCommand(['cluster', 'delete', 'malm']),
      registryRemoval,
    ]);
    expect(await readFile(serverStatePath(), 'utf8')).toBe(record);

    // The cluster is gone; the recorded registry and network still exist.
    const second = runner((argv) => {
      if (argv[0] === 'docker' && argv[1] === 'network' && argv[2] === 'inspect') {
        return networkSnapshot('k3d', 0);
      }
      if (argv[0] === 'docker' && argv[1] === 'inspect' && argv.at(-1) === 'k3d-malm-registry') {
        return argv[3] === '{{.Id}}' ? { stdout: registryId } : { stdout: 'running' };
      }
      return absentContainer(argv);
    });
    expect(await serverDown({ run: second.run })).toStrictEqual({
      cluster: 'malm',
      removed: true,
      profile_removed: false,
      warnings: [],
    });
    expect(second.calls).toStrictEqual([
      serverInspection,
      agentInspection,
      preparationAgentInspection,
      registryInspection,
      registryRemoval,
      networkInspection,
      networkRemoval,
    ]);
    await expect(stat(serverStatePath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test.each(['k3d-malm-agent-0', 'k3d-malm-agent-1'])(
    'removes owned %s left without its server',
    async (agent) => {
      await seedState();
      const { calls, run } = runner((argv) => {
        if (argv[1] === 'inspect' && argv.at(-1) === agent) {
          return { stdout: argv[3]?.startsWith('{{.State.Status}}') ? 'running' : 'malm-cli' };
        }
        return absentContainer(argv);
      });
      expect(await serverDown({ run })).toStrictEqual({
        cluster: 'malm',
        removed: true,
        profile_removed: false,
        warnings: [],
      });
      expect(calls).toStrictEqual([
        serverInspection,
        agentInspection,
        ...(agent === 'k3d-malm-agent-0' ? [agentOwnership] : []),
        preparationAgentInspection,
        ...(agent === 'k3d-malm-agent-1' ? [preparationAgentOwnership] : []),
        registryInspection,
        k3dCommand(['cluster', 'delete', 'malm']),
        networkInspection,
      ]);
    },
  );

  test('leaves an unowned agent node alone and reports it', async () => {
    await seedState();
    const { calls, run } = runner((argv) => {
      if (argv[1] === 'inspect' && argv.at(-1) === 'k3d-malm-agent-0') {
        return { stdout: argv[3]?.startsWith('{{.State.Status}}') ? 'running' : 'another-owner' };
      }
      return absentContainer(argv);
    });
    expect(await serverDown({ run })).toStrictEqual({
      cluster: 'malm',
      removed: false,
      profile_removed: false,
      warnings: [
        'A k3d agent node named k3d-malm-agent-0 exists but this CLI did not create it; it was left untouched.',
      ],
    });
    expect(calls).toStrictEqual([
      inspectContainer('k3d-malm-server-0'),
      inspectContainer('k3d-malm-agent-0'),
      inspectContainer('k3d-malm-agent-0', '{{index .Config.Labels "malm.io/owner"}}'),
      preparationAgentInspection,
      registryInspection,
    ]);
  });

  test('preserves the owned cluster when its 128-PID node has a different owner', async () => {
    await seedState();
    const record = await readFile(serverStatePath(), 'utf8');
    const { calls, run } = runner((argv) =>
      argv.join(' ') === preparationAgentOwnership.join(' ')
        ? { stdout: 'another-owner' }
        : runningServer(argv),
    );

    await expect(serverDown({ run })).rejects.toMatchObject({
      code: 'CLUSTER_DELETE_FAILED',
      message: 'The local cluster cannot be deleted while k3d-malm-agent-1 has a different owner.',
    });
    expect(calls).toStrictEqual(ownedNodeInspections);
    expect(await readFile(serverStatePath(), 'utf8')).toBe(record);
    expect(boundary.remove).not.toHaveBeenCalled();
  });

  test('leaves a foreign cluster alone and reports it', async () => {
    await seedState();
    const { calls, run } = runner((argv) => {
      if (argv[1] === 'inspect' && argv.at(-1) === 'k3d-malm-server-0') {
        return { stdout: argv[3]?.startsWith('{{.State.Status}}') ? 'running' : 'another-owner' };
      }
      return absentContainer(argv);
    });
    expect((await serverDown({ run })).warnings).toStrictEqual([
      'A k3d cluster named malm exists but this CLI did not create it; it was left untouched.',
    ]);
    expect(calls).toStrictEqual([
      serverInspection,
      serverOwnership,
      agentInspection,
      preparationAgentInspection,
      registryInspection,
    ]);
  });

  test('a credential store failure is reported as a warning and does not block down', async () => {
    await seedState();
    boundary.remove.mockRejectedValue(new Error('keyring unavailable'));
    const { run } = runner(absentContainer);
    const result = await serverDown({ run });
    expect(result.profile_removed).toBe(false);
    expect(result.warnings).toStrictEqual([
      'The local profile could not be removed from the credential store: keyring unavailable',
    ]);
    await expect(stat(serverStatePath())).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
