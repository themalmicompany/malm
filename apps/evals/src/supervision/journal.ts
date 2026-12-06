import { constants } from 'node:fs';
import { open, mkdir, lstat } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { launchJournalSchema } from './assignment.schema.ts';
import { errorCode } from '@malm/os-compat';
import { syncDirectory } from '../storage/io/atomic-file.ts';

export const durableDirectory = async (directory: string, root = '/var/lib/malm/work') => {
  const suffix = relative(root, directory);
  if (isAbsolute(suffix) || suffix.split('/').includes('..')) {
    throw new Error('Worker directory escapes its private root.');
  }
  let current = root;
  for (const part of ['', ...suffix.split('/').filter(Boolean)]) {
    if (part) {
      const parent = current;
      current = join(current, part);
      try {
        await mkdir(current, { mode: 0o700 });
        await syncDirectory(parent);
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') {
          throw error;
        }
      }
    }
    const metadata = await lstat(current);
    if (
      !metadata.isDirectory() ||
      metadata.isSymbolicLink() ||
      metadata.uid !== process.getuid?.() ||
      (metadata.mode & 0o077) !== 0
    ) {
      throw new Error('Worker directory must be private, owned and free of symlinks.');
    }
    await syncDirectory(current);
  }
};
export const readJournal = async (path: string) => {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return launchJournalSchema.parse(JSON.parse(await handle.readFile('utf8')));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
};
