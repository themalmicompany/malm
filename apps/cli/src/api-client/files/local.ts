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

class JsonSyntaxError extends Error {
  constructor(readonly location: { line: number; column: number }) {
    super('invalid JSON');
  }
}

const failsEarly = (text: string) => {
  try {
    JSON.parse(text);
  } catch (error) {
    // A cut-off prefix of valid JSON only fails by running out of input, at or past its end.
    const message = String(error);
    const position = /position (\d+)/u.exec(message);
    return position ? Number(position[1]) < text.length : !/end of JSON input/u.test(message);
  }
  return false;
};

// Node 22 may omit the error position, so older wording is read first and the offending character is otherwise found by bisecting prefixes.
const jsonErrorOffset = (text: string, message: string) => {
  const position = /position (\d+)/u.exec(message);
  if (position) {
    return Number(position[1]);
  }
  if (!failsEarly(text)) {
    return text.length;
  }
  let low = 1;
  let high = text.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (failsEarly(text.slice(0, middle))) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low - 1;
};

const parseJson = (text: string) => {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    const lineColumn = /line (\d+) column (\d+)/u.exec(error.message);
    if (lineColumn) {
      throw new JsonSyntaxError({ line: Number(lineColumn[1]), column: Number(lineColumn[2]) });
    }
    const lines = text.slice(0, jsonErrorOffset(text, error.message)).split('\n');
    throw new JsonSyntaxError({ line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 });
  }
};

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
    const text = bytes.subarray(0, length).toString('utf8');
    return schema.parse(parseJson(text));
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
    if (error instanceof JsonSyntaxError) {
      throw new CliError({
        code: 'LOCAL_JSON_INVALID',
        message: `The local file is not valid JSON (line ${String(error.location.line)}, column ${String(error.location.column)}).`,
        hint: 'Fix the JSON syntax, then repeat the same command.',
        details: { path, ...error.location },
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
