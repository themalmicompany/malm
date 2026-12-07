import { lstat, readdir } from 'node:fs/promises';
import type { PreparationOptions } from '../../../prepare.schema.ts';

export const preparationBytes = async (path: string): Promise<number> => {
  const info = await lstat(path);
  if (
    info.uid !== process.getuid?.() ||
    info.isSymbolicLink() ||
    info.mode & 0o022 ||
    (!info.isDirectory() && !info.isFile())
  ) {
    throw new Error('Unsafe owned build workspace.');
  }
  if (info.isFile()) {
    if (info.nlink !== 1) {
      throw new Error('Shared owned build inode.');
    }
    return info.size;
  }
  const names = await readdir(path);
  if (names.length > 10000) {
    throw new Error('Owned build workspace inventory exceeded.');
  }
  let bytes = 0;
  for (const name of names) {
    bytes += await preparationBytes(`${path}/${name}`);
  }
  return bytes;
};

export const preparationBuildBytes = async (preparation: PreparationOptions) => {
  const sibling = `${preparation.directory}.containers`;
  const info = await lstat(sibling).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  return (
    (await preparationBytes(preparation.directory)) + (info ? await preparationBytes(sibling) : 0)
  );
};
