import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { controllerConfig } from './config.fixture.ts';
import type * as FileSystem from 'node:fs/promises';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { sha256 } from '@malm/contracts';
import { pinnedControllerRuntime, retainedControllerRuntime } from './release.ts';

const host = vi.hoisted(() => ({
  files: new Map<string, { text: string; uid: number; mode: number }>(),
  directories: new Map<string, { uid: number; mode: number }>(),
  lstat: vi.fn<(path: string) => Promise<unknown>>(),
  open: vi.fn<(path: string) => Promise<unknown>>(),
}));
const state = vi.hoisted((): { requested: { artifact_sha256: string } | null } => ({
  requested: null,
}));

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof FileSystem>()),
  lstat: host.lstat,
  open: host.open,
}));
vi.mock('./state.ts', () => ({
  optionalControllerFact: () => Promise.resolve(state.requested),
}));

const runtimeDirectory = '/opt/malm/eval';
const installedReleases = '/opt/malm';
const recordedDirectory = '/var/lib/malm-controller/runtime';
const absent = () => Object.assign(new Error('Absent'), { code: 'ENOENT' });

const releaseContents = {
  'dist/kubernetes.js': 'kubernetes',
  'dist/trial-capture.js': 'trial-capture',
  'dist/eval-runtime/execution/kubernetes/kubernetes-control.py': 'kubernetes-control',
  'dist/eval-runtime/execution/harbor/harbor-kubernetes-environment.py': 'harbor',
};

const manifestFor = (contents: Record<string, string>) => ({
  node: '22.23.5' as const,
  files: Object.fromEntries(
    Object.entries(contents).map(([name, text]) => [
      name,
      { sha256: sha256(Buffer.from(text)), bytes: Buffer.byteLength(text) },
    ]),
  ),
});

const release = (contents: Record<string, string> = releaseContents) => {
  const manifest = manifestFor(contents);
  return { manifest, sha256: sha256(Buffer.from(JSON.stringify(manifest))) };
};

const install = (directory: string, contents: Record<string, string>, uid = 0) => {
  const installed = release(contents);
  host.directories.set(directory, { uid, mode: 0o555 });
  host.files.set(join(directory, 'build-manifest.json'), {
    text: JSON.stringify(installed.manifest),
    uid: 0,
    mode: 0o400,
  });
  for (const [name, text] of Object.entries(contents)) {
    host.files.set(join(directory, name), { text, uid: 0, mode: 0o400 });
  }
  return installed;
};

const configFor = (runtimeSha256: string) =>
  controllerConfig({
    CONTROLLER_RUNTIME_DIRECTORY: runtimeDirectory,
    CONTROLLER_RUNTIME_SHA256: runtimeSha256,
  });

// The controller image runs the pinned Node; these tests run on any local Node 22.
const localNode = process.versions.node;
const runOnNode = (value: string) => {
  Object.defineProperty(process.versions, 'node', { value, configurable: true });
};
afterEach(() => {
  runOnNode(localNode);
});

beforeEach(() => {
  runOnNode(manifestFor({}).node);
  vi.clearAllMocks();
  host.files.clear();
  host.directories.clear();
  state.requested = null;
  host.lstat.mockImplementation((path) => {
    for (const [directory, info] of host.directories) {
      if (path === directory || path.startsWith(directory + '/')) {
        return Promise.resolve({
          isDirectory: () => true,
          isSymbolicLink: () => false,
          uid: info.uid,
          mode: info.mode,
        });
      }
    }
    return Promise.reject(absent());
  });
  host.open.mockImplementation((path) => {
    const file = host.files.get(path);
    if (!file) {
      return Promise.reject(absent());
    }
    return Promise.resolve({
      stat: () =>
        Promise.resolve({
          isFile: () => true,
          uid: file.uid,
          mode: file.mode,
          size: Buffer.byteLength(file.text),
          mtimeMs: 1,
          ctimeMs: 1,
        }),
      readFile: () => Promise.resolve(file.text),
      createReadStream: () => [Buffer.from(file.text)],
      close: () => Promise.resolve(),
    });
  });
});

test('the current action hash selects and verifies the configured release', async () => {
  const installed = install(runtimeDirectory, releaseContents);
  const config = configFor(installed.sha256);

  const pinned = await pinnedControllerRuntime(config, installed.sha256);

  expect(pinned.runtime).toStrictEqual(config);
  expect(pinned.manifest).toStrictEqual(installed.manifest);
});

test('a retained action hash selects its original sealed release after an upgrade', async () => {
  const retainedContents = { ...releaseContents, 'dist/extra.js': 'retained' };
  const retained = release(retainedContents);
  const directory = join(installedReleases, retained.sha256);
  install(directory, retainedContents);
  const config = configFor('a'.repeat(64));

  const pinned = await pinnedControllerRuntime(config, retained.sha256);

  expect(pinned.runtime).toStrictEqual({
    ...config,
    CONTROLLER_RUNTIME_SHA256: retained.sha256,
    CONTROLLER_RUNTIME_DIRECTORY: directory,
  });
  expect(pinned.manifest).toStrictEqual(retained.manifest);
  expect(config.CONTROLLER_RUNTIME_SHA256).toBe('a'.repeat(64));
  await expect(pinnedControllerRuntime(config, retained.sha256)).resolves.toStrictEqual(pinned);
});

test('a missing retained release stops selection without repinning the action', async () => {
  const config = configFor('a'.repeat(64));

  await expect(pinnedControllerRuntime(config, 'b'.repeat(64))).rejects.toMatchObject({
    code: 'CONTROLLER_RELEASE_MISSING',
  });
  expect(config.CONTROLLER_RUNTIME_SHA256).toBe('a'.repeat(64));
});

test('a retained release that is not privately installed is rejected', async () => {
  const retainedContents = { ...releaseContents, 'dist/extra.js': 'retained' };
  const retained = release(retainedContents);
  install(join(installedReleases, retained.sha256), retainedContents, 1000);
  const config = configFor('a'.repeat(64));

  await expect(pinnedControllerRuntime(config, retained.sha256)).rejects.toThrow(
    'Controller runtime directory is not privately installed.',
  );
});

test('a retained release whose manifest identity changed is rejected', async () => {
  const directory = join(installedReleases, 'c'.repeat(64));
  const installed = install(directory, { ...releaseContents, 'dist/extra.js': 'retained' });
  expect(installed.sha256).not.toBe('c'.repeat(64));
  const config = configFor('a'.repeat(64));

  await expect(pinnedControllerRuntime(config, 'c'.repeat(64))).rejects.toThrow(
    'Controller runtime release identity changed.',
  );
});

test('a retained record resumes its original release while the configured release stays current', async () => {
  const retainedContents = { ...releaseContents, 'dist/extra.js': 'retained' };
  const retained = release(retainedContents);
  install(join(installedReleases, retained.sha256), retainedContents);
  state.requested = { artifact_sha256: retained.sha256 };
  const config = configFor('a'.repeat(64));

  await expect(retainedControllerRuntime(config, recordedDirectory)).resolves.toStrictEqual({
    ...config,
    CONTROLLER_RUNTIME_SHA256: retained.sha256,
    CONTROLLER_RUNTIME_DIRECTORY: join(installedReleases, retained.sha256),
  });
  expect(config.CONTROLLER_RUNTIME_SHA256).toBe('a'.repeat(64));
});

test('a matching retained record returns the configured release without another lookup', async () => {
  const config = configFor('a'.repeat(64));
  state.requested = { artifact_sha256: config.CONTROLLER_RUNTIME_SHA256 };

  await expect(retainedControllerRuntime(config, recordedDirectory)).resolves.toStrictEqual(config);
  expect(host.lstat).not.toHaveBeenCalled();
});
