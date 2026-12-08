import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { registryPort, serverUp } from '../../apps/cli/src/server/lifecycle.ts';

import { useServerEnvironment, home, runner, defaultRespond, source } from './server.fixture.ts';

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

describe('server preflight', () => {
  test('reports a missing source checkout without running a process', async () => {
    const { calls, run } = runner();
    await expect(serverUp({ source: join(home, 'missing') }, { run })).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
    });
    expect(calls).toStrictEqual([]);
  });

  test('reports Docker when the daemon cannot be reached', async () => {
    const run = () => Promise.reject(new Error('spawn docker ENOENT'));
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'DOCKER_UNAVAILABLE',
    });
  });

  test('reports Docker when docker info fails', async () => {
    const { run } = runner((argv) =>
      argv.includes('info') ? { code: 1, stderr: 'Cannot connect' } : {},
    );
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'DOCKER_UNAVAILABLE',
    });
  });

  test('reports low Docker memory with the documented minimum', async () => {
    const { run } = runner((argv) =>
      argv.includes('info') ? { stdout: String(4 * 1024 ** 3) } : {},
    );
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'LOW_MEMORY',
      details: { available_bytes: 4 * 1024 ** 3, minimum_bytes: 6 * 1024 ** 3 },
    });
  });

  test('reports the API port in use before building', async () => {
    const { calls, run } = runner(defaultRespond);
    await expect(
      serverUp({ source }, { run, portInUse: (port) => Promise.resolve(port === 3100) }),
    ).rejects.toMatchObject({ code: 'PORT_IN_USE', details: { port: 3100, role: 'api' } });
    expect(calls.some((argv) => argv[0] === 'pnpm')).toBe(false);
  });

  test('reports the k3d API port in use', async () => {
    const { run } = runner(defaultRespond);
    await expect(
      serverUp({ source }, { run, portInUse: (port) => Promise.resolve(port === 6445) }),
    ).rejects.toMatchObject({ code: 'PORT_IN_USE', details: { port: 6445, role: 'k3d-api' } });
  });

  test('reports the registry port in use', async () => {
    const { run } = runner(defaultRespond);
    await expect(
      serverUp({ source }, { run, portInUse: (port) => Promise.resolve(port === registryPort) }),
    ).rejects.toMatchObject({
      code: 'PORT_IN_USE',
      details: { port: registryPort, role: 'registry' },
    });
  });

  test('never adopts an existing cluster without this CLI ownership label', async () => {
    const { calls, run } = runner((argv) =>
      argv[1] === 'inspect' && argv.at(-1) === 'k3d-malm-server-0'
        ? { stdout: argv[3]?.startsWith('{{.State.Status}}') ? 'running' : '<no value>' }
        : defaultRespond(argv),
    );
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'CLUSTER_EXISTS',
    });
    expect(calls.some((argv) => argv.includes('delete'))).toBe(false);
    expect(calls.some((argv) => argv.includes('create'))).toBe(false);
  });

  test('never adopts an existing registry this CLI did not create', async () => {
    const { calls, run } = runner((argv) =>
      argv[1] === 'inspect' && argv.at(-1) === 'k3d-malm-registry'
        ? { stdout: 'running' }
        : defaultRespond(argv),
    );
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'REGISTRY_EXISTS',
    });
    expect(calls.some((argv) => argv.includes('delete'))).toBe(false);
    expect(calls.some((argv) => argv.includes('create'))).toBe(false);
  });
});
