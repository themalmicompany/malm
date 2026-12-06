import { beforeEach, expect, test, vi } from 'vitest';
import { boundedRuntimeScope } from './bounded-scope.ts';

const host = vi.hoisted(() => ({ files: new Map<string, string>() }));
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn((path: string) =>
    host.files.has(path)
      ? Promise.resolve(host.files.get(path))
      : Promise.reject(Object.assign(new Error('absent'), { code: 'ENOENT' })),
  ),
}));

const root = '/sys/fs/cgroup';
const files = (pids: string) => {
  host.files = new Map([
    ['/proc/self/cgroup', '0::/\n'],
    [root + '/memory.max', '805306368\n'],
    [root + '/memory.swap.max', '0\n'],
    [root + '/pids.max', pids + '\n'],
    [root + '/cpu.max', '50000 100000\n'],
  ]);
};

beforeEach(() => {
  host.files.clear();
});

test('the non-compute rule still requires exactly 192 pids', async () => {
  files('192');
  await expect(boundedRuntimeScope(false)).resolves.toMatchObject({
    bounds: { pids_max: '192' },
  });
});

test.each(['max', '191', '0'])('the non-compute rule rejects %s pids', async (pids) => {
  files(pids);
  await expect(boundedRuntimeScope(false)).rejects.toThrow(
    'Kubernetes runtime child scope differs from its admitted profile.',
  );
});

test('the compute rule accepts the pod-level max or a number', async () => {
  files('max');
  await expect(boundedRuntimeScope(true)).resolves.toMatchObject({ bounds: { pids_max: 'max' } });
  files('192');
  await expect(boundedRuntimeScope(true)).resolves.toMatchObject({ bounds: { pids_max: '192' } });
});

test('the exact memory and CPU rules stay in force in pod mode', async () => {
  files('max');
  host.files.set(root + '/memory.max', '805306369\n');
  await expect(boundedRuntimeScope(true)).rejects.toThrow('differs from its admitted profile');

  files('max');
  host.files.set(root + '/cpu.max', '50000 200000\n');
  await expect(boundedRuntimeScope(true)).rejects.toThrow('differs from its admitted profile');

  files('max');
  host.files.set(root + '/memory.swap.max', '1\n');
  await expect(boundedRuntimeScope(true)).rejects.toThrow('differs from its admitted profile');
});
