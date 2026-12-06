import { v4 as randomUUID } from 'uuid';
import { constants } from 'node:fs';
import { mkdir, rename, writeFile, lstat, realpath, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';

import { canonicalJson, toJsonValue, parseJson } from '@malm/contracts';
import type { PreparedEvalCandidate } from '@malm/eval-contracts';
import { preparationOptionsSchema, preparationOwnerSchema } from '../preparation/prepare.schema.ts';
import type { PreparationOptions } from '../preparation/prepare.schema.ts';
import { syncDirectory } from './io/atomic-file.ts';

const preparationsDirectory = (evaluationId: string): string =>
  join(process.env['MALM_HOME'] ?? join(homedir(), '.malm'), 'evaluations', evaluationId);

const privateDirectory = async (directory: string) => {
  const stat = await lstat(directory);
  if (
    resolve(directory) !== directory ||
    (await realpath(directory)) !== directory ||
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  ) {
    throw new Error('Scoped preparation requires a canonical private owned directory.');
  }
};
const scopedOptions = (evaluationId: string, options: PreparationOptions) => {
  const parsed = preparationOptionsSchema.parse(options);
  if (
    parsed.owner.evaluation_id !== evaluationId ||
    resolve(parsed.directory) !== parsed.directory
  ) {
    throw new Error('Scoped preparation owner does not match this evaluation.');
  }
  return parsed;
};
const sealedFile = async (path: string, bytes: Uint8Array) => {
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
};
const verifyOwner = async (options: PreparationOptions) => {
  await privateDirectory(options.directory);
  const file = await open(
    join(options.directory, 'preparation-owner.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await file.stat();
    if (
      !before.isFile() ||
      before.uid !== process.getuid?.() ||
      (before.mode & 0o777) !== 0o400 ||
      before.size > 16384
    ) {
      throw new Error('Scoped preparation ownership is not sealed.');
    }
    const bytes = Buffer.alloc(16385);
    let length = 0;
    while (length < bytes.length) {
      const result = await file.read(bytes, length, bytes.length - length, length);
      if (!result.bytesRead) {
        break;
      }
      length += result.bytesRead;
    }
    const after = await file.stat();
    const owner = preparationOwnerSchema.parse(
      parseJson(bytes.subarray(0, length).toString('utf8')),
    );
    if (
      length !== before.size ||
      before.size !== after.size ||
      before.mode !== after.mode ||
      before.uid !== after.uid ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      canonicalJson(toJsonValue(owner)).hash !==
        canonicalJson(toJsonValue({ ...options, schema_version: 1 })).hash
    ) {
      throw new Error('Scoped preparation ownership changed.');
    }
  } finally {
    await file.close();
  }
};
export const createPreparationDirectory = async (
  evaluationId: string,
  options?: PreparationOptions,
): Promise<string> => {
  if (options) {
    const scoped = scopedOptions(evaluationId, options);
    await privateDirectory(dirname(scoped.directory));
    await mkdir(scoped.directory, { mode: 0o700 });
    await syncDirectory(dirname(scoped.directory));
    await sealedFile(
      join(scoped.directory, 'preparation-owner.json'),
      canonicalJson(toJsonValue({ ...scoped, schema_version: 1 })).bytes,
    );
    return scoped.directory;
  }
  const directory = join(preparationsDirectory(evaluationId), 'preparations', randomUUID());
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
};

export const savePreparedEvalCandidate = async (
  evaluationId: string,
  candidate: PreparedEvalCandidate,
  options?: PreparationOptions,
): Promise<void> => {
  if (options) {
    const scoped = scopedOptions(evaluationId, options);
    await verifyOwner(scoped);
    await sealedFile(
      join(scoped.directory, 'prepared-candidate.json'),
      Buffer.from(`${JSON.stringify(candidate, null, 2)}\n`),
    );
    return;
  }
  const directory = preparationsDirectory(evaluationId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'prepared-candidate.json');
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(candidate, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
};
