import { mkdir, readFile } from 'node:fs/promises';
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

describe('server down preserves state', () => {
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
});
