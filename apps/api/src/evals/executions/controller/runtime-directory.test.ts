import { expect, test, vi } from 'vitest';

type Entry = {
  kind: 'directory' | 'file' | 'symlink' | 'fifo' | 'socket';
  uid: number;
  mode: number;
  nlink?: number;
};

const host = vi.hoisted(() => {
  const calls: [string, ...unknown[]][] = [];
  const entries = new Map<string, Entry>();
  return { calls, entries };
});

vi.mock('node:fs/promises', () => ({
  lchown: vi.fn((path: string, uid: number, gid: number) => {
    host.calls.push(['lchown', path, uid, gid]);
    const entry = host.entries.get(path);
    if (entry) {
      entry.uid = uid;
    }
    return Promise.resolve();
  }),
  lstat: vi.fn((path: string) => {
    host.calls.push(['lstat', path]);
    const entry = host.entries.get(path);
    if (!entry) {
      return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    }
    return Promise.resolve({
      uid: entry.uid,
      mode: entry.mode,
      nlink: entry.nlink ?? 1,
      isDirectory: () => entry.kind === 'directory',
      isFile: () => entry.kind === 'file',
      isSymbolicLink: () => entry.kind === 'symlink',
    });
  }),
  readdir: vi.fn((path: string) => {
    host.calls.push(['readdir', path]);
    const names = [...host.entries.keys()]
      .filter((key) => key.startsWith(path + '/') && !key.slice(path.length + 1).includes('/'))
      .map((key) => key.slice(path.length + 1));
    return Promise.resolve(
      names.map((name) => {
        const entry = host.entries.get(path + '/' + name);
        return {
          name,
          isDirectory: () => entry?.kind === 'directory',
          isFile: () => entry?.kind === 'file',
          isSymbolicLink: () => entry?.kind === 'symlink',
        };
      }),
    );
  }),
}));

import { reclaimDirectoryFromRuntime, reclaimTreeFromRuntime } from './runtime-directory.ts';

const reset = (entries: [string, Entry][]) => {
  host.calls.length = 0;
  host.entries.clear();
  for (const [path, entry] of entries) {
    host.entries.set(path, { ...entry });
  }
};

const directory = (uid: number, mode: number): Entry => ({ kind: 'directory', uid, mode });
const file = (uid: number, mode: number, nlink = 1): Entry => ({
  kind: 'file',
  uid,
  mode,
  nlink,
});

test('takes a runtime-owned private directory back for the controller', async () => {
  reset([['/controller/runtime', directory(2000, 0o700)]]);
  await expect(reclaimDirectoryFromRuntime('/controller/runtime')).resolves.toBe(true);
  expect(host.calls).toStrictEqual([
    ['lstat', '/controller/runtime'],
    ['lchown', '/controller/runtime', 0, 2000],
  ]);
  expect(host.entries.get('/controller/runtime')?.uid).toBe(0);
});

test('a directory the controller already owns needs no reclaim', async () => {
  reset([['/controller/runtime', directory(0, 0o700)]]);
  await expect(reclaimDirectoryFromRuntime('/controller/runtime')).resolves.toBe(false);
  expect(host.calls).toStrictEqual([['lstat', '/controller/runtime']]);
});

test('a missing directory is left for its caller to handle', async () => {
  reset([]);
  await expect(reclaimDirectoryFromRuntime('/controller/runtime')).resolves.toBe(false);
});

test('a runtime directory in any mode but 0700 is refused, not guessed', async () => {
  reset([['/controller/runtime', directory(2000, 0o750)]]);
  await expect(reclaimDirectoryFromRuntime('/controller/runtime')).rejects.toMatchObject({
    code: 'RUNTIME_DIRECTORY_NOT_PRIVATE',
    path: '/controller/runtime',
  });
  expect(host.calls).toStrictEqual([['lstat', '/controller/runtime']]);
});

test('a symlink is refused instead of reclaimed', async () => {
  reset([
    ['/controller/runtime', { kind: 'symlink', uid: 2000, mode: 0o700 }],
    ['/controller/runtime/evidence', directory(0, 0o700)],
  ]);
  await expect(reclaimDirectoryFromRuntime('/controller/runtime')).rejects.toMatchObject({
    code: 'RUNTIME_DIRECTORY_REDIRECTED',
    path: '/controller/runtime',
  });
});

test('reclaims a stopped tree bottom-up, taking ownership before reading entries', async () => {
  reset([
    ['/controller/spool', directory(2000, 0o500)],
    ['/controller/spool/manifest.json', file(2000, 0o400)],
    ['/controller/spool/files', directory(2000, 0o500)],
    ['/controller/spool/files/trial.json', file(2000, 0o400)],
  ]);
  await reclaimTreeFromRuntime('/controller/spool');
  expect(host.calls).toStrictEqual([
    ['lstat', '/controller/spool'],
    ['lchown', '/controller/spool', 0, 2000],
    ['readdir', '/controller/spool'],
    ['lstat', '/controller/spool/manifest.json'],
    ['lchown', '/controller/spool/manifest.json', 0, 2000],
    ['lstat', '/controller/spool/files'],
    ['lstat', '/controller/spool/files'],
    ['lchown', '/controller/spool/files', 0, 2000],
    ['readdir', '/controller/spool/files'],
    ['lstat', '/controller/spool/files/trial.json'],
    ['lchown', '/controller/spool/files/trial.json', 0, 2000],
  ]);
});

test('a runtime tree that is group-writable is refused, not reclaimed', async () => {
  reset([['/controller/spool', directory(2000, 0o770)]]);
  await expect(reclaimTreeFromRuntime('/controller/spool')).rejects.toMatchObject({
    code: 'RUNTIME_DIRECTORY_INSECURE',
    path: '/controller/spool',
  });
});

test('a symlink inside a stopped tree is skipped and left in place', async () => {
  reset([
    ['/controller/spool', directory(2000, 0o500)],
    ['/controller/spool/escape', { kind: 'symlink', uid: 2000, mode: 0o777 }],
    ['/controller/spool/files', directory(2000, 0o500)],
    ['/controller/spool/files/trial.json', file(2000, 0o400)],
  ]);
  await reclaimTreeFromRuntime('/controller/spool');
  expect(host.calls).not.toContainEqual(['lchown', '/controller/spool/escape', 0, 2000]);
  expect(host.entries.get('/controller/spool/escape')?.uid).toBe(2000);
  expect(host.entries.get('/controller/spool/files/trial.json')?.uid).toBe(0);
});

test('a FIFO or socket inside a stopped tree is skipped without following it', async () => {
  reset([
    ['/controller/spool', directory(2000, 0o500)],
    ['/controller/spool/fifo', { kind: 'fifo', uid: 2000, mode: 0o600 }],
    ['/controller/spool/socket', { kind: 'socket', uid: 2000, mode: 0o600 }],
  ]);
  await reclaimTreeFromRuntime('/controller/spool');
  expect(host.calls).not.toContainEqual(['lchown', '/controller/spool/fifo', 0, 2000]);
  expect(host.calls).not.toContainEqual(['lchown', '/controller/spool/socket', 0, 2000]);
  expect(host.entries.get('/controller/spool/fifo')?.uid).toBe(2000);
});

test('a runtime file with another hardlink is refused, not re-owned', async () => {
  reset([
    ['/controller/spool', directory(2000, 0o500)],
    ['/controller/spool/shared.json', file(2000, 0o400, 2)],
  ]);
  await expect(reclaimTreeFromRuntime('/controller/spool')).rejects.toMatchObject({
    code: 'RUNTIME_DIRECTORY_HARDLINKED',
    path: '/controller/spool/shared.json',
  });
  expect(host.entries.get('/controller/spool/shared.json')?.uid).toBe(2000);
});
