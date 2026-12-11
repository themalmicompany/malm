import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { inputPathSchema, inputFileSchema, inputPlanRequestSchema } from '@malm/eval-contracts';
import { CliError, cliErrors } from '../../../errors.ts';
import { apiClientError } from '../../client.ts';

export const secretFile = (value: string) =>
  value
    .split('/')
    .some((part) =>
      /(?:^|[._-])(?:auth|credentials?|cookies?|secrets?|login|tokens?)(?:[._-]|$)|^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$)|\.(?:pem|key|p12|pfx)$/iu.test(
        part,
      ),
    );
/** Refuse a parent directory that is missing, not a directory or a link. */
const assertRealParents = async (root: string, path: string) => {
  let current = root;
  for (const segment of path.split('/').slice(0, -1)) {
    current = join(current, segment);
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw apiClientError('INPUT_PATH_INVALID', 'Input paths cannot contain directory links.');
    }
  }
};

/** Whether the opened descriptor is the single-link regular file at `absolute`, not a link. */
const isSealedRegularFile = async (before: Stats, absolute: string) => {
  const target = await lstat(absolute);
  return (
    before.isFile() &&
    before.nlink === 1 &&
    !target.isSymbolicLink() &&
    before.ino === target.ino &&
    before.dev === target.dev &&
    (await realpath(absolute)) === absolute
  );
};

/** Hash exactly `before.size` bytes and refuse a file that changed while it was read. */
const hashOpenedInput = async (file: FileHandle, before: Stats) => {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of file.createReadStream({
    autoClose: false,
    start: 0,
    end: before.size,
  })) {
    if (!(chunk instanceof Uint8Array)) {
      // openInputs reports any unreadable input with this code and message.
      throw apiClientError('INPUT_INVALID', 'The declared input could not be read safely.');
    }
    bytes += chunk.byteLength;
    if (bytes > before.size) {
      throw apiClientError('INPUT_CHANGED', 'An input changed during hashing.');
    }
    hash.update(chunk);
  }
  const after = await file.stat();
  if (
    bytes !== before.size ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs
  ) {
    throw apiClientError('INPUT_CHANGED', 'An input changed during hashing.');
  }
  return { bytes, sha256: hash.digest('hex') };
};

const openInput = async (root: string, path: string) => {
  inputPathSchema.parse(path);
  if (secretFile(path)) {
    throw apiClientError('INPUT_FORBIDDEN', 'Credential and login files cannot be uploaded.');
  }
  await assertRealParents(root, path);
  const absolute = join(root, path);
  const file = await open(
    absolute,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await file.stat();
    if (!(await isSealedRegularFile(before, absolute))) {
      throw apiClientError(
        'INPUT_PATH_INVALID',
        'Inputs must be regular files inside the configuration directory, without links.',
      );
    }
    const { bytes, sha256 } = await hashOpenedInput(file, before);
    const executable = (before.mode & 0o111) !== 0;
    const descriptor = inputFileSchema.parse({
      path,
      bytes,
      sha256,
      ...(executable ? { executable } : {}),
    });
    return { file, descriptor };
  } catch (error) {
    await file.close();
    throw error;
  }
};

export const openInputs = async (directory: string, paths: string[]) => {
  const root = await realpath(directory);
  const files: Awaited<ReturnType<typeof openInput>>[] = [];
  try {
    if (new Set(paths).size !== paths.length) {
      // Setup never declares a path twice; this reports the same INTERNAL error as before.
      throw cliErrors.internal();
    }
    for (const path of paths) {
      try {
        files.push(await openInput(root, path));
      } catch (error) {
        const definition = {
          message:
            error instanceof CliError
              ? error.message
              : 'The declared input could not be read safely.',
          hint: 'Correct this input path, permissions or file contents, then repeat setup.',
          details: { stage: 'validate_input', input_path: path, input_index: files.length },
        };
        throw error instanceof CliError
          ? new CliError({ ...definition, code: error.code }, 'external')
          : new CliError({ ...definition, code: 'INPUT_INVALID' });
      }
    }
    inputPlanRequestSchema.parse({
      expected_revision: 1,
      files: files.map((item) => item.descriptor),
    });
    return files;
  } catch (error) {
    await Promise.all(files.map((item) => item.file.close()));
    throw error;
  }
};
