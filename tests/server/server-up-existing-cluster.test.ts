import { readFile } from 'node:fs/promises';
import { describe, expect, test, vi } from 'vitest';
import { serverUp } from '../../apps/cli/src/server/lifecycle.ts';
import { serverStateSchema } from '../../apps/cli/src/server/server.schema.ts';
import { serverStatePath, writeServerState } from '../../apps/cli/src/server/state.ts';

import {
  useServerEnvironment,
  registryId,
  replacementRegistryId,
  runner,
  inspectContainer,
  nodeHealthChecks,
  runningServer,
  source,
  seedState,
  helmCommand,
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

describe('server up', () => {
  test('a re-run upgrades without recreating the cluster or registry', async () => {
    await seedState();
    const { calls, run } = runner(runningServer);
    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(true) });
    expect(result.port).toBe(3100);
    expect(calls.some((argv) => argv.includes('create'))).toBe(false);
    expect(calls.some((argv) => argv.includes('image') && argv.includes('import'))).toBe(true);
    expect(calls.at(-1)).toStrictEqual(helmCommand());
  });

  test.each([true, false])(
    'refuses registry reuse with recorded ID present = %s',
    async (recorded) => {
      await seedState();
      const state = serverStateSchema.parse(JSON.parse(await readFile(serverStatePath(), 'utf8')));
      if (!recorded) {
        delete state.registry_container_id;
        await writeServerState(state);
      }
      const record = await readFile(serverStatePath(), 'utf8');
      const { calls, run } = runner((argv) =>
        argv.at(-1) === 'k3d-malm-registry' && argv[3] === '{{.Id}}'
          ? { stdout: recorded ? replacementRegistryId : registryId }
          : runningServer(argv),
      );

      await expect(serverUp({ source }, { run })).rejects.toMatchObject({
        code: 'REGISTRY_EXISTS',
      });
      expect(await readFile(serverStatePath(), 'utf8')).toBe(record);
      expect(calls).toStrictEqual([
        ['docker', 'info', '--format', '{{.MemTotal}}'],
        inspectContainer('k3d-malm-server-0'),
        inspectContainer('k3d-malm-server-0', '{{index .Config.Labels "malm.io/owner"}}'),
        ...nodeHealthChecks(),
        inspectContainer('k3d-malm-registry'),
        inspectContainer('k3d-malm-registry', '{{.Id}}'),
      ]);
    },
  );

  const healthFormat =
    '{{.State.Status}} {{.State.Restarting}} {{.RestartCount}} {{index .Config.Labels "k3d.node.staticIP"}}';
  const nodeIpFatal =
    'time="2026-12-08T03:10:00Z" level=fatal msg="Failed to start networking: unable to initialize network policy controller: error getting node subnet: failed to find interface with specified node ip"';
  const waitHint = (node: string) =>
    `Wait a minute and run malm server up again; a node often recovers by itself after a restart. If it keeps failing, read docker logs ${node} for the cause.`;
  const unhealthy = (node: string, health: string | string[]) => {
    const states = [health].flat();
    let reads = 0;
    return runner((argv) => {
      if (argv.at(-1) === node && argv[3] === healthFormat) {
        const stdout = states[Math.min(reads, states.length - 1)] ?? '';
        reads += 1;
        return { stdout };
      }
      return argv[1] === 'logs'
        ? { stdout: '', stderr: 'level=info msg="Starting k3s"\n' + nodeIpFatal + '\n' }
        : runningServer(argv);
    });
  };

  test('a node that healed itself after restarts passes once its count holds', async () => {
    await seedState();
    const { calls, run } = unhealthy('k3d-malm-agent-0', 'running false 7 ');
    const sleep = vi.fn(() => Promise.resolve());
    await serverUp({ source }, { run, sleep, portInUse: () => Promise.resolve(true) });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(calls.some((argv) => argv[1] === 'logs')).toBe(false);
  });

  test('a node still restarting after the wait fails with its fatal line', async () => {
    await seedState();
    const { run } = unhealthy('k3d-malm-agent-0', [
      'restarting true 7 ',
      'running false 8 ',
      'restarting true 9 ',
    ]);
    const sleep = vi.fn(() => Promise.resolve());
    await expect(serverUp({ source }, { run, sleep })).rejects.toMatchObject({
      code: 'CLUSTER_NODE_UNHEALTHY',
      message: `The local cluster node k3d-malm-agent-0 is not healthy after 90 seconds (state restarting, restarting). Its last fatal log line: ${nodeIpFatal}`,
      hint: waitHint('k3d-malm-agent-0'),
      details: {
        node: 'k3d-malm-agent-0',
        state: 'restarting',
        restarting: true,
        restart_count: 9,
        pinned: false,
      },
    });
    expect(sleep).toHaveBeenCalledTimes(18);
  });

  test.each([
    {
      name: 'an unpinned server',
      node: 'k3d-malm-server-0',
      health: 'restarting true 42 <no value>',
      hint: 'The server node got a new Docker IP address after a restart, and this cluster was created by an older Malm without a fixed one, so it cannot start again. Back up anything you need, then run malm server down and malm server up. down deletes the local server data; clusters created by this version keep their address.',
    },
    {
      name: 'a pinned server',
      node: 'k3d-malm-server-0',
      health: 'restarting true 42 172.18.0.4',
      hint: waitHint('k3d-malm-server-0'),
    },
    {
      name: 'an agent',
      node: 'k3d-malm-agent-1',
      health: 'exited false 3 ',
      hint: waitHint('k3d-malm-agent-1'),
    },
  ])('names the recovery for $name', async ({ node, health, hint }) => {
    await seedState();
    const { run } = unhealthy(node, health);
    await expect(
      serverUp({ source }, { run, sleep: () => Promise.resolve() }),
    ).rejects.toMatchObject({ code: 'CLUSTER_NODE_UNHEALTHY', hint });
  });

  test('a different explicit port on an existing cluster needs a rebuild', async () => {
    await seedState({ port: 3200 });
    const { calls, run } = runner(runningServer);
    await expect(
      serverUp({ source, port: 3100, portExplicit: true }, { run }),
    ).rejects.toMatchObject({
      code: 'PORT_MISMATCH',
      details: { current_port: 3200, requested_port: 3100 },
    });
    expect(calls.some((argv) => argv[0] === 'pnpm')).toBe(false);
  });
});
