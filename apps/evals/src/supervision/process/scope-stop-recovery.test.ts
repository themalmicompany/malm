import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { JsonValue } from '@malm/contracts';
import type { z } from 'zod';
import type * as FileSystem from 'node:fs/promises';

const host = vi.hoisted(() => ({
  readFile: vi.fn(),
  stat: vi.fn(),
  readScope: vi.fn(),
  generation: vi.fn(),
  running: vi.fn<(identity: { pid: number }) => Promise<boolean>>(),
  readLaunch: vi.fn(),
  seal: vi.fn<
    (
      path: string,
      schema: z.ZodType<JsonValue>,
      value: JsonValue,
    ) => Promise<{ value: JsonValue; sha256: string }>
  >(),
}));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof FileSystem>()),
  readFile: host.readFile,
  stat: host.stat,
}));
vi.mock('../capture/files.ts', () => ({
  anchored: () =>
    Promise.resolve({
      stat: () => Promise.resolve({ uid: 0, mode: 0o700 }),
      close: () => Promise.resolve(),
    }),
}));
vi.mock('../../runtime/linux-process.ts', () => ({
  processIdentity: () =>
    Promise.resolve({
      boot_id: '30000000-0000-4000-8000-000000000001',
      pid: 100,
      start_ticks: '100',
    }),
  processStillRunning: host.running,
}));
vi.mock('../controller/files.ts', () => ({
  optionalControllerFile: () => Promise.resolve(null),
  sealControllerFile: host.seal,
}));
vi.mock('./launch.ts', () => ({
  readScopedLaunch: host.readLaunch,
}));
vi.mock('./scope-identity.ts', () => ({
  readRecoveryScope: host.readScope,
  assertScopeGeneration: host.generation,
}));

const hash = (value: Parameters<typeof toJsonValue>[0]) => canonicalJson(toJsonValue(value)).hash;
const identity = { boot_id: '30000000-0000-4000-8000-000000000001', pid: 100, start_ticks: '100' };
const unit = 'malm-task-30000000-0000-4000-8000-000000000002-1.scope';
const cgroup = `/system.slice/${unit}`;
const fact = <T extends Parameters<typeof toJsonValue>[0]>(value: T) => ({
  value,
  sha256: hash(value),
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('process', { ...process, platform: 'linux', getuid: () => 0 });
  host.readLaunch.mockResolvedValue({
    intent: fact({ unit, controller: identity }),
    launcher: fact({ identity: { ...identity, pid: 101 } }),
    scope: fact({
      unit,
      boot_id: identity.boot_id,
      cgroup,
      cgroup_inode: '42',
      active_enter_usec: '123',
    }),
    authorized: null,
    outcome: null,
  });
  host.readScope.mockResolvedValue({
    LoadState: 'not-found',
    ActiveState: 'inactive',
    ControlGroup: '',
    ActiveEnterTimestampMonotonic: '0',
  });
  host.running.mockResolvedValue(false);
  host.generation.mockResolvedValue(undefined);
  host.stat.mockResolvedValue({ ino: 42n });
  host.readFile.mockResolvedValue('populated 0\n');
  host.seal.mockImplementation((_path, schema, value) =>
    Promise.resolve(fact(schema.parse(value))),
  );
});
afterEach(() => vi.unstubAllGlobals());

test('records a new stop observation after the original scope was already collected', async () => {
  const { readScopedLaunch } = await import('./launch.ts');
  const { recoverScopedLaunchStop } = await import('./recovery.ts');
  const result = await recoverScopedLaunchStop(
    '/owned/launch',
    await readScopedLaunch('/owned/launch'),
    cgroup,
  );
  expect({
    kind: result.kind,
    launcher_dead: result.recovery_stopped?.launcher_dead,
    scope_stopped: result.recovery_stopped?.scope_stopped,
    cgroup_empty: result.recovery_stopped?.cgroup_empty,
    same_scope: result.recovery_intent?.cgroup === cgroup,
    observed_by: result.recovery_intent?.observer,
    writes: host.seal.mock.calls.map(([path]) => path),
    generation_verified: host.generation.mock.calls.length,
  }).toStrictEqual({
    kind: 'recovered_scope_stop',
    launcher_dead: true,
    scope_stopped: true,
    cgroup_empty: true,
    same_scope: true,
    observed_by: identity,
    writes: ['/owned/launch/recovery-stop-intent.json', '/owned/launch/recovery-stopped.json'],
    generation_verified: 1,
  });
});

test.each(['live_launcher', 'populated_cgroup', 'changed_generation', 'different_scope'])(
  'retains ownership for %s',
  async (reason) => {
    if (reason === 'live_launcher') {
      host.running.mockImplementation((value) => Promise.resolve(value.pid === 101));
    }
    if (reason === 'populated_cgroup') {
      host.readFile.mockResolvedValue('populated 1\n');
    }
    if (reason === 'changed_generation') {
      host.generation.mockRejectedValue(new Error('Generation changed'));
    }
    if (reason === 'different_scope') {
      host.readScope.mockResolvedValue({
        LoadState: 'loaded',
        ActiveState: 'failed',
        ControlGroup: '/foreign',
        ActiveEnterTimestampMonotonic: '0',
      });
    }
    const { readScopedLaunch } = await import('./launch.ts');
    const { recoverScopedLaunchStop } = await import('./recovery.ts');
    await expect(
      recoverScopedLaunchStop('/owned/launch', await readScopedLaunch('/owned/launch'), cgroup),
    ).rejects.toThrow();
    expect(host.seal.mock.calls).toStrictEqual([]);
  },
);
