import { constants } from 'node:fs';
import { open, mkdir, rename, link, unlink, lstat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ZodError, type z } from 'zod';
import { canonicalJson, toJsonValue, zodIssueDetails } from '@malm/contracts';
import { CliError } from '../../errors.ts';
import type { JsonValue } from '@malm/contracts';
import { apiClientError } from '../client.ts';
import { errorCode } from '@malm/os-compat';

export const readLocalJson = async <T extends z.ZodType>(
  path: string,
  schema: T,
  maximum = 2 * 1024 ** 2,
) => {
  let file: FileHandle | undefined;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > maximum) {
      throw apiClientError(
        'LOCAL_FILE_NOT_REGULAR',
        'Choose a bounded regular file without links.',
      );
    }
    const bytes = Buffer.alloc(maximum + 1);
    let length = 0;
    while (length < bytes.length) {
      const part = await file.read(bytes, length, bytes.length - length, length);
      if (part.bytesRead === 0) {
        break;
      }
      length += part.bytesRead;
    }
    const after = await file.stat();
    if (
      length !== before.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw apiClientError('LOCAL_FILE_CHANGED', 'The local file changed while it was read.');
    }
    return schema.parse(JSON.parse(bytes.subarray(0, length).toString('utf8')));
  } catch (error) {
    if (error instanceof ZodError) {
      throw new CliError({
        code: 'LOCAL_SCHEMA_INVALID',
        message: 'The local JSON file does not match the required configuration or receipt schema.',
        hint: 'Correct the indicated fields, then repeat the same command. No replacement execution is needed.',
        details: {
          path,
          ...zodIssueDetails(error.issues),
        },
      });
    }
    if (error instanceof SyntaxError) {
      throw new CliError({
        code: 'LOCAL_JSON_INVALID',
        message: 'The local file is not valid JSON.',
        hint: 'Fix the JSON syntax, then repeat the same command.',
        details: { path },
      });
    }
    if (errorCode(error) === 'ENOENT') {
      throw new CliError({
        code: 'LOCAL_FILE_MISSING',
        message: 'The selected local JSON file does not exist.',
        hint: 'Check the path or create the evaluation configuration before repeating the command.',
        details: { path },
      });
    }
    const code = errorCode(error);
    if (code !== undefined && ['EACCES', 'EPERM', 'EISDIR', 'ELOOP'].includes(code)) {
      throw new CliError({
        code: 'LOCAL_FILE_UNREADABLE',
        message: 'The local JSON file could not be opened safely.',
        hint: 'Choose a readable regular file without symlinks and check its permissions.',
        details: { path, reason: code },
      });
    }
    throw error;
  } finally {
    await file?.close();
  }
};

export const optionalLocalJson = async <T extends z.ZodType>(path: string, schema: T) => {
  try {
    return await readLocalJson(path, schema);
  } catch (error) {
    if (error instanceof CliError && error.code === 'LOCAL_FILE_MISSING') {
      return null;
    }
    throw error;
  }
};

export const writeLocalJson = (path: string, value: JsonValue, exclusive = false) =>
  writeLocalFile(path, canonicalJson(toJsonValue(value)).bytes, exclusive);

export const writeLocalFile = async (
  path: string,
  bytes: Uint8Array | string,
  exclusive = false,
) => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const previous = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (previous && (!previous.isFile() || previous.isSymbolicLink() || previous.nlink !== 1)) {
    throw apiClientError(
      'LOCAL_FILE_NOT_REGULAR',
      'The receipt destination must be a regular file.',
    );
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(
    temporary,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    if (exclusive) {
      await link(temporary, path);
      await unlink(temporary);
    } else {
      await rename(temporary, path);
    }
    const directory = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
};
