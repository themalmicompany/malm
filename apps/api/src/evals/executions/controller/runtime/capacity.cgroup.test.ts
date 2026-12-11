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

import { type ParentReservation, controllerBlockingLimit } from './capacity.ts';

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
const report: ParentReservation = {
  scope: {
    org_id: '10000000-0000-4000-8000-000000000001',
    evaluation_id: '10000000-0000-4000-8000-000000000006',
    execution_id: '10000000-0000-4000-8000-000000000007',
    request_id: '10000000-0000-4000-8000-000000000008',
    controller_id: '60000000-0000-4000-8000-000000000001',
    action_revision: 1,
  },
  automatic_trial_id: undefined,
  phase: 'report',
  resources: {
    concurrency: 1,
    cpu_millis: 500,
    memory_mib: 768,
    disk_mib: 128,
    pids: 192,
    timeout_seconds: 0,
  },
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

test('runs finalize, recovery, report and preparation on host memory when cgroup headroom is small', async () => {
  // A 1 GiB controller on a host with 13 GiB free: 900 MiB used, 118 MiB of it reclaimable
  // cache, so 242 MiB of cgroup headroom. Runtimes live outside the controller container.
  hostAvailable(13n * GiB);
  cgroup(String(GiB), 900n * MiB, `anon 1\ninactive_file ${String(118n * MiB)}\n`);
  host.held = 3;

  for (const demand of [
    { scopes: [trial(failed)], admission: false },
    { scopes: [], admission: false },
    { scopes: [], admission: false, actions: [report] },
    { scopes: [], admission: false, next: { resources: report.resources, phase: 'preparation' } },
    { scopes: [], admission: true },
  ] as const) {
    await expect(controllerBlockingLimit(config, pool, demand)).resolves.toBeNull();
    expect(memoryAvailable()).toBe(13n * GiB);
  }
});

test('a 1 GiB controller admits its ninth compute trial and holds the tenth', async () => {
  hostAvailable(13n * GiB);
  cgroup(String(GiB), 200n * MiB, 'inactive_file 0\n');
  const tracked = (count: number) => Array.from({ length: count }, () => trial(ordinary));

  host.held = 8;
  await expect(
    controllerBlockingLimit(config, pool, { scopes: tracked(8), admission: true }),
  ).resolves.toBeNull();
  host.held = 9;
  await expect(
    controllerBlockingLimit(config, pool, { scopes: tracked(9), admission: true }),
  ).resolves.toBe('controller_memory');
});

test('holds a compute trial until the live working set leaves room for its processes', async () => {
  hostAvailable(13n * GiB);

  cgroup(String(GiB), 928n * MiB, 'inactive_file 0\n');
  await expect(
    controllerBlockingLimit(config, pool, { scopes: [], admission: true }),
  ).resolves.toBeNull();

  // Reclaimable cache does not count against the working set.
  cgroup(String(GiB), 1000n * MiB, `inactive_file ${String(72n * MiB)}\n`);
  await expect(
    controllerBlockingLimit(config, pool, { scopes: [], admission: true }),
  ).resolves.toBeNull();
  cgroup(String(GiB), 929n * MiB, 'inactive_file 0\n');
  await expect(
    controllerBlockingLimit(config, pool, { scopes: [], admission: true }),
  ).resolves.toBe('controller_memory');
});

test('skips the controller check when the cgroup is unlimited or absent', async () => {
  hostAvailable(13n * GiB);

  cgroup('max', 2n * GiB, 'inactive_file 0\n');
  await expect(
    controllerBlockingLimit(config, pool, { scopes: [], admission: true }),
  ).resolves.toBeNull();

  host.files.clear();
  hostAvailable(13n * GiB);
  await expect(
    controllerBlockingLimit(config, pool, { scopes: [], admission: true }),
  ).resolves.toBeNull();
});

test('refuses to admit when a limited cgroup does not report its inactive file cache', async () => {
  hostAvailable(8n * GiB);
  cgroup(String(GiB), 0n, 'anon 1\n');

  await expect(
    controllerBlockingLimit(config, pool, { scopes: [], admission: true }),
  ).rejects.toThrow('Controller memory headroom is unavailable.');
  // Other work never reads the cgroup.
  await expect(
    controllerBlockingLimit(config, pool, { scopes: [], admission: false }),
  ).resolves.toBeNull();
});
