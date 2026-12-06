import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { errorCode } from '@malm/os-compat';

/**
 * The one durable write for CLI-owned files: a private temporary file that `wx`
 * refuses to reuse, synced, then renamed over the target. The mode is applied
 * even under a permissive umask, and the temporary is removed on failure.
 */
export const writeFileAtomic = async (
  path: string,
  contents: string,
  mode = 0o600,
): Promise<void> => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', mode);
    try {
      await handle.chmod(mode);
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
};

/** True when anything, including a dangling symlink, exists at the path. */
export const pathExists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
};
