import type { Stats } from 'node:fs';
import { lchown, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const runtimeUid = 2000;
const controllerUid = 0;
const privateDirectoryMode = 0o700;
// Hosts without the controller's uid-0 setup (tests, a developer's machine) own
// their state directories as the process user.
const processUid = process.getuid?.() ?? controllerUid;

/**
 * A stable refusal for a directory the controller may not enter. The local
 * controller runs as uid 0 without DAC_OVERRIDE, so a directory owned by 2000 is
 * opaque to it even though the process is root.
 */
export class RuntimeDirectoryError extends Error {
  readonly code: string;
  readonly path: string;

  constructor(code: string, path: string, detail: string) {
    super(`${code}: ${detail} (${path})`);
    this.name = 'RuntimeDirectoryError';
    this.code = code;
    this.path = path;
  }
}

const redirected = (path: string) =>
  new RuntimeDirectoryError('RUNTIME_DIRECTORY_REDIRECTED', path, 'path is not a directory');
const notOwned = (path: string, uid: number) =>
  new RuntimeDirectoryError(
    'RUNTIME_DIRECTORY_NOT_OWNED',
    path,
    `directory is owned by ${String(uid)}`,
  );
const notPrivate = (path: string, mode: number) =>
  new RuntimeDirectoryError(
    'RUNTIME_DIRECTORY_NOT_PRIVATE',
    path,
    `runtime directory mode ${mode.toString(8)} is not 0700`,
  );
const hardLinked = (path: string) =>
  new RuntimeDirectoryError(
    'RUNTIME_DIRECTORY_HARDLINKED',
    path,
    'runtime file has more than one link',
  );

const optionalLstat = async (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });

const assertDirectory = (info: Stats, path: string) => {
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw redirected(path);
  }
};

/**
 * Take one directory back from the runtime user. A crashed attempt may leave it
 * at 2000:2000 0700; anything else is refused instead of guessed. `lchown` is
 * deliberate: it never follows a symlink planted between `lstat` and the change.
 * Callers reclaim only after the child or runtime stop is confirmed, so no
 * runtime process can swap the path while it is being reclaimed.
 */
export const reclaimDirectoryFromRuntime = async (directory: string) => {
  const info = await optionalLstat(directory);
  if (!info) {
    return false;
  }
  assertDirectory(info, directory);
  if (info.uid === controllerUid || info.uid === processUid) {
    return false;
  }
  if (info.uid !== runtimeUid) {
    throw notOwned(directory, info.uid);
  }
  if ((info.mode & 0o777) !== privateDirectoryMode) {
    throw notPrivate(directory, info.mode & 0o777);
  }
  await lchown(directory, controllerUid, runtimeUid);
  return true;
};

const assertTreeOwner = (path: string, info: Stats) => {
  if (info.uid === runtimeUid || info.uid === controllerUid || info.uid === processUid) {
    return;
  }
  throw notOwned(path, info.uid);
};

/**
 * Reclaim a stopped runtime tree so the controller can traverse it. Children are
 * visited only after their parent is controller-owned. Agent output commonly
 * contains symlinks, FIFOs and sockets (virtualenvs, `node_modules/.bin`); those
 * are never followed and never re-owned, and are left where the runtime put
 * them. The root itself must still be a real directory. Ownership changes never
 * touch modes, so a runtime-writable directory cannot become group- or
 * other-writable here. A runtime file with more than one link is refused: a
 * planted hardlink would otherwise re-own another attempt's file.
 */
export const reclaimTreeFromRuntime = async (directory: string) => {
  const info = await optionalLstat(directory);
  if (!info) {
    return;
  }
  assertDirectory(info, directory);
  assertTreeOwner(directory, info);
  if (info.uid === runtimeUid) {
    if (info.mode & 0o022) {
      throw new RuntimeDirectoryError(
        'RUNTIME_DIRECTORY_INSECURE',
        directory,
        'runtime directory is group- or other-writable',
      );
    }
    await lchown(directory, controllerUid, runtimeUid);
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const nested = await lstat(path);
    if (nested.isSymbolicLink()) {
      continue;
    }
    if (nested.isDirectory()) {
      await reclaimTreeFromRuntime(path);
      continue;
    }
    if (!nested.isFile()) {
      continue;
    }
    assertTreeOwner(path, nested);
    if (nested.uid !== runtimeUid) {
      continue;
    }
    if (nested.nlink > 1) {
      throw hardLinked(path);
    }
    await lchown(path, controllerUid, runtimeUid);
  }
};
