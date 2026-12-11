import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import type * as FileSystem from 'node:fs/promises';
import type { ControllerScope } from '@malm/eval-contracts';
import { openDatabase } from '../../../../database/connection.ts';
import type * as telemetry from '../telemetry.ts';
import { controllerConfig } from '../config.fixture.ts';
import { failed, ordinary } from '../runtime-group.fixture.ts';

const host = vi.hoisted(() => ({
  files: new Map<string, string>(),
  held: 0,
  observeHeadroom: vi.fn<(values: { memory_available: bigint }) => void>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof FileSystem>()),
  readFile: (path: string) => {
    const contents = host.files.get(path);
    return contents === undefined
      ? Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' }))
      : Promise.resolve(contents);
  },
  statfs: () => Promise.resolve({ bavail: 1n << 24n, bsize: 4096n }),
}));
vi.mock('../telemetry.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof telemetry>()),
  observeControllerHeadroom: host.observeHeadroom,
}));

import { controllerBlockingLimit } from './capacity.ts';

const MiB = 1024n ** 2n;
const GiB = 1024n ** 3n;
const config = controllerConfig();
/** One connection pool, never connected: `execute` returns the fixed held count. */
const pool = Object.assign(openDatabase(config.CONTROLLER_DATABASE_URL), {
  execute: () => Promise.resolve({ rows: [{ count: host.held }] }),
});
const trial = (scope: ControllerScope) => ({ scope, runtimeUnit: null });
const hostAvailable = (bytes: bigint) =>
  host.files.set('/proc/meminfo', `MemAvailable: ${String(bytes / 1024n)} kB\n`);
const cgroup = (limit: string, current: bigint, stat: string) => {
  host.files.set('/sys/fs/cgroup/memory.max', `${limit}\n`);
  host.files.set('/sys/fs/cgroup/memory.current', `${String(current)}\n`);
  host.files.set('/sys/fs/cgroup/memory.stat', stat);
};
const memoryAvailable = () => host.observeHeadroom.mock.lastCall?.[0].memory_available;

beforeEach(() => {
  host.files.clear();
  host.held = 0;
  host.observeHeadroom.mockClear();
});

afterAll(async () => {
  await pool.$client.end();
});

test('admits compute trials up to the cgroup limit less its working set', async () => {
  // A 1 GiB controller on a host with 13 GiB free: 900 MiB used, 118 MiB of it reclaimable cache.
  hostAvailable(13n * GiB);
  cgroup(String(GiB), 900n * MiB, `anon 1\ninactive_file ${String(118n * MiB)}\nactive_file 2\n`);

  host.held = 1;
  await expect(
    controllerBlockingLimit(config, pool, { scopes: [trial(failed)], admission: true }),
  ).resolves.toBeNull();
  expect(memoryAvailable()).toBe(242n * MiB);

  host.held = 2;
  await expect(
    controllerBlockingLimit(config, pool, {
      scopes: [trial(failed), trial(ordinary)],
      admission: true,
    }),
  ).resolves.toBe('memory');
});

test('uses host memory when the cgroup is unlimited or has more room than the host', async () => {
  hostAvailable(512n * MiB);

  cgroup('max', 900n * MiB, 'inactive_file 0\n');
  await expect(
    controllerBlockingLimit(config, pool, { scopes: [], admission: true }),
  ).resolves.toBeNull();
  expect(memoryAvailable()).toBe(512n * MiB);

  cgroup(String(4n * GiB), 0n, 'inactive_file 0\n');
  await expect(
    controllerBlockingLimit(config, pool, { scopes: [], admission: true }),
  ).resolves.toBeNull();
  expect(memoryAvailable()).toBe(512n * MiB);
});

test('refuses to admit when a limited cgroup does not report its inactive file cache', async () => {
  hostAvailable(8n * GiB);
  cgroup(String(GiB), 0n, 'anon 1\n');

  await expect(
    controllerBlockingLimit(config, pool, { scopes: [], admission: true }),
  ).rejects.toThrow('Controller memory headroom is unavailable.');
  expect(host.observeHeadroom).not.toHaveBeenCalled();
});
