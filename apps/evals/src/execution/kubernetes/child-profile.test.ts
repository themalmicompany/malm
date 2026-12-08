import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import type * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { sha256 } from '@malm/contracts';
import {
  assertProjectedToken,
  childPodGreeting,
  isCredentialFreeChild,
  secretEnvironment,
} from './child-profile.ts';

const host = vi.hoisted(() => ({
  scope: vi.fn(),
  lstat: vi.fn(),
  stat: vi.fn(),
  realpath: vi.fn(),
  readFile: vi.fn(),
}));

vi.mock('./bounded-scope.ts', () => ({ boundedRuntimeScope: host.scope }));
vi.mock('node:fs/promises', () => ({
  lstat: host.lstat,
  stat: host.stat,
  realpath: host.realpath,
  readFile: host.readFile,
}));

const uid = '50000000-0000-4000-8000-000000000001';
const manifest = Buffer.from('{"files":{}}\n');
const scope = {
  cgroup: '/',
  bounds: {
    memory_max: '805306368',
    swap_max: '0',
    pids_max: 'max',
    cpu_max: '50000 100000',
  },
};

const env = { MALM_CHILD_POD: '1', MALM_RUNTIME_POD_UID: uid };

test('a pod child emits its pod uid and sealed release after the offline checks', async () => {
  host.lstat.mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  host.readFile.mockResolvedValue(manifest);
  host.scope.mockResolvedValue(scope);

  await expect(
    childPodGreeting({ module: import.meta.url, uid: 2000, env }),
  ).resolves.toStrictEqual({
    profile: 'offline',
    ...scope,
    release: sha256(manifest),
    greeting: 'ready ' + uid + ' ' + sha256(manifest),
  });
  expect(host.scope).toHaveBeenCalledWith(true);
});

test('a pod child with a service-account token is refused', async () => {
  host.lstat.mockResolvedValue({});

  await expect(childPodGreeting({ module: import.meta.url, uid: 2000, env })).rejects.toThrow(
    'must not receive a service-account token',
  );
});

test('a pod child without its pod identity is refused', async () => {
  await expect(childPodGreeting({ module: import.meta.url, uid: 2000, env: {} })).rejects.toThrow(
    'Child pod requires its Kubernetes pod identity.',
  );
  await expect(childPodGreeting({ module: import.meta.url, uid: 0, env })).rejects.toThrow(
    'Child pod requires its Kubernetes pod identity.',
  );
});

const cgroupFiles = (memory: string, pids = 'max') =>
  new Map<string, string>([
    ['/proc/self/cgroup', '0::/\n'],
    ['/sys/fs/cgroup/memory.max', memory + '\n'],
    ['/sys/fs/cgroup/memory.swap.max', '0\n'],
    ['/sys/fs/cgroup/pids.max', pids + '\n'],
    ['/sys/fs/cgroup/cpu.max', '50000 100000\n'],
  ]);

const readCgroup = (files: Map<string, string>) =>
  host.readFile.mockImplementation((path: string) => Promise.resolve(files.get(path) ?? manifest));

test('the inspector pod proves its own 256 MiB profile, not the offline rule', async () => {
  host.lstat.mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  const files = cgroupFiles(String(256 * 1024 ** 2));
  readCgroup(files);
  host.scope.mockClear();

  await expect(
    childPodGreeting({ module: import.meta.url, uid: 2000, env, profiles: ['inspector'] }),
  ).resolves.toMatchObject({
    bounds: {
      memory_max: String(256 * 1024 ** 2),
      swap_max: '0',
      pids_max: 'max',
      cpu_max: '50000 100000',
    },
    greeting: 'ready ' + uid + ' ' + sha256(manifest),
  });
  expect(host.scope).not.toHaveBeenCalled();
});

test('the inspector pod refuses the offline or an unbounded profile', async () => {
  host.lstat.mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  readCgroup(cgroupFiles('805306368'));
  await expect(
    childPodGreeting({ module: import.meta.url, uid: 2000, env, profiles: ['inspector'] }),
  ).rejects.toThrow('differs from its admitted profile');

  readCgroup(cgroupFiles('268435456', '192'));
  await expect(
    childPodGreeting({ module: import.meta.url, uid: 2000, env, profiles: ['inspector'] }),
  ).resolves.toMatchObject({ bounds: { pids_max: '192' } });

  const swapped = cgroupFiles('268435456');
  swapped.set('/sys/fs/cgroup/memory.swap.max', '1\n');
  readCgroup(swapped);
  await expect(
    childPodGreeting({ module: import.meta.url, uid: 2000, env, profiles: ['inspector'] }),
  ).rejects.toThrow('differs from its admitted profile');
});

test('an online pod proves its own projected token and the bounded compute rule', async () => {
  host.lstat.mockResolvedValue({ isDirectory: () => true });
  host.stat.mockResolvedValue({ isFile: () => true });
  host.realpath.mockImplementation((path: string) =>
    Promise.resolve(
      path.endsWith('/token') ? '/var/run/secrets/kubernetes.io/serviceaccount/..data/token' : path,
    ),
  );
  host.readFile.mockResolvedValue(manifest);
  host.scope.mockResolvedValue(scope);

  await expect(
    childPodGreeting({
      module: import.meta.url,
      uid: 2000,
      env,
      profiles: ['offline', 'online'],
    }),
  ).resolves.toStrictEqual({
    profile: 'online',
    ...scope,
    release: sha256(manifest),
    greeting: 'ready ' + uid + ' ' + sha256(manifest),
  });
  expect(host.scope).toHaveBeenCalledWith(true);
});

test('an online pod refuses a token that escapes its projected mount', async () => {
  host.lstat.mockResolvedValue({ isDirectory: () => true });
  host.stat.mockResolvedValue({ isFile: () => true });
  host.realpath.mockImplementation((path: string) =>
    Promise.resolve(
      path.endsWith('/token') ? '/var/lib/malm-controller/kubeconfig/child.kubeconfig' : path,
    ),
  );

  await expect(
    childPodGreeting({ module: import.meta.url, uid: 2000, env, profiles: ['online'] }),
  ).rejects.toThrow('Online child pod token escapes its projected mount.');
});

const sandbox = (outside: boolean) => {
  const root = mkdtempSync(join(tmpdir(), 'malm-token-'));
  const data = join(root, 'run/secrets/sa/..2026_01_01');
  mkdirSync(data, { recursive: true });
  mkdirSync(join(root, 'var'));
  symlinkSync(join(root, 'run'), join(root, 'var/run'));
  writeFileSync(join(root, 'elsewhere'), 'x');
  writeFileSync(join(data, 'token'), 'x');
  symlinkSync(
    outside ? join(root, 'elsewhere') : '..2026_01_01/token',
    join(root, 'run/secrets/sa/token'),
  );
  return join(root, 'var/run/secrets/sa');
};

test('a projected token passes when the mount path itself crosses a symlink', async () => {
  const actual = await vi.importActual<typeof fsPromises>('node:fs/promises');
  host.stat.mockImplementation(actual.stat);
  host.realpath.mockImplementation(actual.realpath);
  await expect(assertProjectedToken(sandbox(false))).resolves.toBeUndefined();
});

test('a token symlinked outside the resolved mount is still refused', async () => {
  const actual = await vi.importActual<typeof fsPromises>('node:fs/promises');
  host.stat.mockImplementation(actual.stat);
  host.realpath.mockImplementation(actual.realpath);
  await expect(assertProjectedToken(sandbox(true))).rejects.toThrow(
    'Online child pod token escapes its projected mount.',
  );
});

test('an online pod requires its projected token', async () => {
  host.lstat.mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));

  await expect(
    childPodGreeting({ module: import.meta.url, uid: 2000, env, profiles: ['online'] }),
  ).rejects.toThrow('Online child pod requires its projected service-account token.');
});

test('a pod child refuses controller, database, storage or cloud credentials', async () => {
  host.lstat.mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));

  for (const name of [
    'CONTROLLER_KUBECONFIG',
    'CONTROLLER_CHILD_TOKEN_FILE',
    'KUBECONFIG',
    'CONTROLLER_DATABASE_URL',
    'S3_SECRET_ACCESS_KEY',
    'HCLOUD_TOKEN',
  ]) {
    await expect(
      childPodGreeting({
        module: import.meta.url,
        uid: 2000,
        env: { ...env, [name]: 'credential' },
      }),
      name,
    ).rejects.toThrow('Child pod must not receive controller, database or cloud credentials.');
  }
});

test('one secret-environment rule covers every sealed child, including the Python reviewer', () => {
  const python = readFileSync(new URL('../review/kubernetes/execute.py', import.meta.url), 'utf8');
  expect(python).toContain(`r"${secretEnvironment.source}"`);
  expect(isCredentialFreeChild(2000, ['PATH'])).toBe(true);
  expect(isCredentialFreeChild(0, ['PATH'])).toBe(false);
  for (const name of ['CONTROLLER_X', 'DATABASE_URL', 'S3_KEY', 'HCLOUD_TOKEN', 'KUBECONFIG']) {
    expect(isCredentialFreeChild(2000, [name])).toBe(false);
  }
  expect(isCredentialFreeChild(2000, ['LINEAR_API_KEY'])).toBe(false);
});
