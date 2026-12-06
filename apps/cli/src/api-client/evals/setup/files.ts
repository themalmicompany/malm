import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { inputPathSchema, inputFileSchema, inputPlanRequestSchema } from '@malm/eval-contracts';
import { CliError } from '../../../errors.ts';
import { apiClientError } from '../../client.ts';

const secretFile = (value: string) =>
  value
    .split('/')
    .some((part) =>
      /(?:^|[._-])(?:auth|credentials?|cookies?|secrets?|login|tokens?)(?:[._-]|$)|^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$)|\.(?:pem|key|p12|pfx)$/iu.test(
        part,
      ),
    );
const openInput = async (root: string, path: string) => {
  inputPathSchema.parse(path);
  if (secretFile(path)) {
    throw apiClientError('INPUT_FORBIDDEN', 'Credential and login files cannot be uploaded.');
  }
  const segments = path.split('/');
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw apiClientError('INPUT_PATH_INVALID', 'Input paths cannot contain directory links.');
    }
  }
  const absolute = join(root, path);
  const file = await open(
    absolute,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await file.stat(),
      target = await lstat(absolute);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      target.isSymbolicLink() ||
      before.ino !== target.ino ||
      before.dev !== target.dev ||
      (await realpath(absolute)) !== absolute
    ) {
      throw apiClientError(
        'INPUT_PATH_INVALID',
        'Inputs must be regular files inside the configuration directory, without links.',
      );
    }
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of file.createReadStream({
      autoClose: false,
      start: 0,
      end: before.size,
    })) {
      if (!(chunk instanceof Uint8Array)) {
        throw new Error('Invalid input stream.');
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
    return { file, descriptor: inputFileSchema.parse({ path, bytes, sha256: hash.digest('hex') }) };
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
      throw new Error('Input inventory must be unique.');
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
