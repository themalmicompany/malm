import { constants } from 'node:fs';
import { open, lstat, readdir, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { canonicalJson, parseJson } from '@malm/contracts';
import type { JsonValue } from '@malm/contracts';
import { syncDirectory } from '../../../../storage/io/atomic-file.ts';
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
export const sealBuilderSpec = async (path: string, value: JsonValue) => {
  const { bytes, hash } = canonicalJson(value);
  if (bytes.length > 65536) {
    throw new Error('Owned builder specification exceeded.');
  }
  const file = await open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(bytes);
    await file.chmod(0o400);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(dirname(path));
  return hash;
};
export const readBuilderSpec = async (path: string) => {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o777) !== 0o400 ||
      info.nlink !== 1 ||
      info.size > 65536
    ) {
      throw new Error('Unsafe sealed builder specification.');
    }
    const bytes = Buffer.alloc(65537);
    let length = 0;
    while (length < bytes.length) {
      const part = await file.read(bytes, length, bytes.length - length, length);
      if (!part.bytesRead) {
        break;
      }
      length += part.bytesRead;
    }
    const after = await file.stat();
    const value = parseJson(bytes.subarray(0, length).toString('utf8'));
    if (
      length !== info.size ||
      info.size !== after.size ||
      info.mtimeMs !== after.mtimeMs ||
      info.ctimeMs !== after.ctimeMs ||
      info.mode !== after.mode ||
      !Buffer.from(canonicalJson(value).bytes).equals(bytes.subarray(0, length))
    ) {
      throw new Error('Changed builder specification.');
    }
    return value;
  } finally {
    await file.close();
  }
};
export const validateBuildLog = async (preparation: PreparationOptions, path?: string) => {
  if (
    path &&
    (resolve(path) !== path ||
      !path.startsWith(`${preparation.directory}/`) ||
      (await realpath(dirname(path))) !== dirname(path))
  ) {
    throw new Error('Invalid owned build log path.');
  }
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
