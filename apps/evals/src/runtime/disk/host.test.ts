import type * as FileSystem from 'node:fs/promises';
import { beforeEach, expect, test, vi } from 'vitest';

const observed = vi.hoisted(() => ({ command: vi.fn(), readFile: vi.fn() }));
vi.mock('../../preparation/docker/resources/manager.ts', () => ({ command: observed.command }));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof FileSystem>()),
  readFile: observed.readFile,
}));
import { assertDiskHelperStopped, assertDiskDetached, readDiskMount, diskCommand } from './host.ts';

const unit = `malmscratch${'a'.repeat(32)}.service`;
const state = (active: string, pid = '0', group = '') => ({
  stdout: Object.entries({
    LoadState: 'loaded',
    ActiveState: active,
    Description: '',
    InvocationID: '',
    MainPID: pid,
    ControlGroup: group,
    MemoryMax: '',
    MemorySwapMax: '',
    TasksMax: '',
    NoNewPrivileges: '',
    CapabilityBoundingSet: '',
    Type: '',
    Restart: '',
  })
    .map(([key, value]) => `${key}=${value}`)
    .join('\n'),
});
const held = new Error('ownership must be held');

beforeEach(() => {
  observed.command.mockReset();
  observed.readFile.mockReset();
});

test('inactive unit still needs an empty process group', async () => {
  observed.command.mockResolvedValue(state('inactive', '0', '/system.slice/helper'));
  observed.readFile.mockResolvedValue('populated 1\n');
  await expect(assertDiskHelperStopped(unit, 20, () => held)).rejects.toBe(held);
  observed.readFile.mockResolvedValue('populated 0\n');
  await expect(assertDiskHelperStopped(unit, 20, () => held)).resolves.toBeUndefined();
});

test.each([20, 40])(
  'deactivation respects the caller budget of %i observations',
  async (attempts) => {
    observed.command.mockResolvedValue(state('deactivating'));
    await expect(assertDiskHelperStopped(unit, attempts, () => held)).rejects.toBe(held);
    expect(observed.command).toHaveBeenCalledTimes(attempts);
  },
);

test('live or unreadable helper state cannot authorize cleanup', async () => {
  observed.command.mockResolvedValue(state('active', '42'));
  await expect(assertDiskHelperStopped(unit, 20, () => held)).rejects.toBe(held);
  observed.command.mockResolvedValue(state('inactive', '0', '/system.slice/helper'));
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  observed.readFile.mockRejectedValue(denied);
  await expect(assertDiskHelperStopped(unit, 20, () => held)).rejects.toBe(denied);
  observed.readFile.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));
  await expect(assertDiskHelperStopped(unit, 20, () => held)).resolves.toBeUndefined();
});

test('cloud scratch uses the sealed helper; existing task and local disks retain FUSE', () => {
  expect(diskCommand('/owned/scratch.ext4', '/owned/scratch')).toStrictEqual([
    '/usr/bin/fuse2fs',
    '/owned/scratch.ext4',
    '/owned/scratch',
    '-f',
    '-o',
    'rw,allow_other,default_permissions,nosuid,nodev,fakeroot',
  ]);
  expect(diskCommand('/owned/scratch.ext4', '/owned/scratch', 'ext4')).toStrictEqual([
    process.execPath,
    '--experimental-strip-types',
    new URL('./kernel-main.ts', import.meta.url).pathname,
    '/owned',
  ]);
});

test('kernel mounts resolve their actual loop backing file and reject altered loop parameters', async () => {
  const mount = {
    target: '/owned/scratch',
    source: '/dev/loop3',
    fstype: 'ext4',
    options: 'rw,nosuid,nodev',
    id: 42,
  };
  observed.command.mockResolvedValue({ stdout: JSON.stringify({ filesystems: [mount] }) });
  observed.readFile.mockImplementation((path: string) =>
    Promise.resolve(
      path.endsWith('/backing_file')
        ? '/owned/scratch.ext4\n'
        : path.endsWith('/autoclear')
          ? '1\n'
          : '0\n',
    ),
  );
  await expect(readDiskMount('/owned/scratch')).resolves.toStrictEqual({
    ...mount,
    source: '/owned/scratch.ext4',
  });
  observed.readFile.mockResolvedValue('1\n');
  await expect(readDiskMount('/owned/scratch')).rejects.toThrow('OWNED_CONTAINER_HELD');
  observed.command.mockResolvedValue({
    stdout: JSON.stringify({ filesystems: [{ ...mount, source: '/dev/sda1' }] }),
  });
  await expect(readDiskMount('/owned/scratch')).rejects.toThrow('OWNED_CONTAINER_HELD');
});

test('cleanup waits for autoclear and refuses a still-attached disk without detaching it', async () => {
  const attached = {
    stdout: JSON.stringify({
      loopdevices: [{ name: '/dev/loop3', 'back-file': '/owned/scratch.ext4' }],
    }),
  };
  const detached = { stdout: JSON.stringify({ loopdevices: [] }) };
  observed.command.mockResolvedValueOnce(attached).mockResolvedValueOnce(detached);
  await expect(assertDiskDetached('/owned/scratch.ext4')).resolves.toBeUndefined();
  observed.command.mockReset().mockResolvedValue(attached);
  await expect(assertDiskDetached('/owned/scratch.ext4')).rejects.toThrow('OWNED_CONTAINER_HELD');
  expect(observed.command).toHaveBeenCalledTimes(40);
  expect(observed.command).toHaveBeenLastCalledWith('/usr/sbin/losetup', [
    '--list',
    '--json',
    '--associated',
    '/owned/scratch.ext4',
    '--output',
    'NAME,BACK-FILE',
  ]);
});
