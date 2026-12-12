import { constants, type Stats } from 'node:fs';
import { chmod, chown, link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import { MTEST_OBSERVATION_DIRECTORY, type LinearObservationReceipt } from '@malm/eval-contracts';
import { errorCode } from '@malm/os-compat';

export type CheckpointFile = { path: string; sha256: string; bytes: number };

export type SealedCopies = { status: 'sealed'; files: [CheckpointFile, CheckpointFile] };

export const readNoFollow = async (path: string) => {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error('Controller observation copy is not a regular file.');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
};

const ensureCopyDirectory = async (directory: string) => {
  await mkdir(directory, { mode: 0o750 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Controller observation directory is redirected.');
  }
  await chmod(directory, 0o750);
  if (process.getuid?.() === 0) {
    await chown(directory, 0, 2000);
  }
};

const syncDirectory = async (directory: string) => {
  const handle = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

/** An existing copy must be a root-owned regular file that already holds the sealed bytes. */
const verifyExistingCopy = async (path: string, existing: Stats, body: Uint8Array) => {
  if (
    !existing.isFile() ||
    existing.isSymbolicLink() ||
    (process.getuid?.() === 0 && existing.uid !== 0)
  ) {
    throw new Error('Controller observation copy is redirected or writable.');
  }
  const bytes = await readNoFollow(path);
  if (bytes.length !== body.length || sha256(bytes) !== sha256(body)) {
    throw new Error('Controller observation path is occupied by different bytes.');
  }
};

/** Write an exclusive temporary file, then hard-link it into place without replacing a racer. */
const linkNewCopy = async (path: string, body: Uint8Array) => {
  const temporary = join(dirname(path), '.observation-' + randomUUID() + '.pending');
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o440,
  );
  try {
    await handle.writeFile(body);
    await handle.chmod(0o440);
    if (process.getuid?.() === 0) {
      await handle.chown(0, 2000);
    }
    await handle.sync();
    try {
      await link(temporary, path);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        throw error;
      }
    }
  } finally {
    await handle.close();
    await unlink(temporary).catch(() => undefined);
  }
  await syncDirectory(dirname(path));
};

/**
 * Publish the canonical JSON of one sealed receipt. The copy is hash-equal to the receipt
 * the controller sealed, even though its bytes are the canonical re-encoding; an existing
 * different copy is a collision.
 */
const placeCopy = async (path: string, body: Uint8Array) => {
  const expected = sha256(body);
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return null;
  });
  if (existing) {
    await verifyExistingCopy(path, existing, body);
    return;
  }
  await linkNewCopy(path, body);
  const bytes = await readNoFollow(path);
  if (bytes.length !== body.length || sha256(bytes) !== expected) {
    throw new Error('Controller observation copy changed during placement.');
  }
};

const copyOf = (receipt: LinearObservationReceipt) => {
  const encoded = canonicalJson(toJsonValue(receipt));
  return { bytes: encoded.bytes, sha256: encoded.hash, size: encoded.bytes.length } as const;
};

/** Place both sealed receipts at their fixed paths and name the staged files. */
export const placeSealedCopies = async (input: {
  target: string;
  snapshot: string;
  paths: { before: string; after: string };
  pair: { before: LinearObservationReceipt; after: LinearObservationReceipt };
}): Promise<SealedCopies> => {
  const before = copyOf(input.pair.before);
  const after = copyOf(input.pair.after);
  await ensureCopyDirectory(join(input.target, input.snapshot, MTEST_OBSERVATION_DIRECTORY));
  await placeCopy(join(input.target, input.paths.before), before.bytes);
  await placeCopy(join(input.target, input.paths.after), after.bytes);
  return {
    status: 'sealed',
    files: [
      { path: input.paths.before, sha256: before.sha256, bytes: before.size },
      { path: input.paths.after, sha256: after.sha256, bytes: after.size },
    ],
  };
};

const baselineCopyIntact = async (target: string, file: CheckpointFile) => {
  const bytes = await readNoFollow(join(target, file.path)).catch(() => null);
  return Boolean(bytes && bytes.length === file.bytes && sha256(bytes) === file.sha256);
};

/**
 * A retry may already hold the two copies in its verified baseline. Reusing them keeps
 * the earlier controller attestation and needs no second Linear read; the staged bytes
 * must still match the committed hashes.
 */
export const reuseBaselineCopies = async (input: {
  baseline: { files: ReadonlyArray<CheckpointFile> } | null;
  paths: [string, string] | null;
  target: string;
}): Promise<SealedCopies | null> => {
  if (!input.baseline || !input.paths) {
    return null;
  }
  const copied = input.paths.map((path) =>
    input.baseline?.files.find((file) => file.path === path),
  );
  const [before, after] = copied;
  if (!before || !after) {
    return null;
  }
  for (const file of [before, after]) {
    if (!(await baselineCopyIntact(input.target, file))) {
      return null;
    }
  }
  return { status: 'sealed', files: [before, after] };
};
