import { constants } from 'node:fs';
import { open, lstat, realpath } from 'node:fs/promises';
import { dirname, join, basename } from 'node:path';
import { canonicalJson, toJsonValue, parseJson } from '@malm/contracts';
import type { z } from 'zod';
import type { PreparationOptions } from '../prepare.schema.ts';
import { syncDirectory } from '../../storage/io/atomic-file.ts';
import { errorCode } from '@malm/os-compat';

export const resourceDirectory = (preparation: PreparationOptions) =>
  join(dirname(preparation.directory), `${basename(preparation.directory)}.resources`);

export const privateResourceDirectory = async (directory: string) => {
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    (await realpath(directory)) !== directory
  ) {
    throw new Error('Preparation resource directory is not private and canonical.');
  }
};

export const sealResourceFile = async <T extends z.ZodObject>(
  path: string,
  schema: T,
  input: z.input<T>,
) => {
  const value = schema.parse(input),
    serialized = canonicalJson(toJsonValue(value));
  if (Buffer.byteLength(serialized.bytes) > 16384) {
    throw new Error('Preparation resource fact exceeds its metadata limit.');
  }
  const file = await open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(serialized.bytes);
    await file.chmod(0o400);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(dirname(path));
  return { value, sha256: serialized.hash };
};

export const readResourceFile = async <T extends z.ZodObject>(path: string, schema: T) => {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (
      !before.isFile() ||
      before.uid !== process.getuid?.() ||
      (before.mode & 0o777) !== 0o400 ||
      before.size > 16384
    ) {
      throw new Error('Preparation resource facts are not sealed.');
    }
    const bytes = Buffer.alloc(16385);
    let length = 0;
    while (length < bytes.length) {
      const part = await file.read(bytes, length, bytes.length - length, length);
      if (!part.bytesRead) {
        break;
      }
      length += part.bytesRead;
    }
    const after = await file.stat(),
      value = schema.parse(parseJson(bytes.subarray(0, length).toString('utf8')));
    const serialized = canonicalJson(toJsonValue(value));
    if (
      length !== before.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      before.mode !== after.mode ||
      before.uid !== after.uid ||
      !Buffer.from(serialized.bytes).equals(bytes.subarray(0, length))
    ) {
      throw new Error('Preparation resource facts changed.');
    }
    return { value, sha256: serialized.hash };
  } finally {
    await file.close();
  }
};

export const optionalResourceFile = async <T extends z.ZodObject>(path: string, schema: T) => {
  try {
    return await readResourceFile(path, schema);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
};
