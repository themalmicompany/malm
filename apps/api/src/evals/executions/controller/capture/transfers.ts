import { constants } from 'node:fs';
import { mkdir, open, lstat, link, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { z } from 'zod';
import { sha256 } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { checkpointFileSchema } from '@malm/eval-contracts';
import { openCaptureFile } from './files.ts';
import { reclaimTreeFromRuntime } from '../runtime-directory.ts';
export const stageCapturedFiles = async (
  store: ObjectStore,
  bucket: string,
  transfer: {
    prefix: string;
    staging: string;
    grant: (bytes: number, operations: number) => Promise<void>;
  },
  directory: string,
  files: z.infer<typeof checkpointFileSchema>[],
  signal: AbortSignal,
) => {
  const prefix = transfer.prefix;
  await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  });
  const owner = await lstat(directory);
  if (
    !owner.isDirectory() ||
    owner.isSymbolicLink() ||
    ![0, 2000].includes(owner.uid) ||
    owner.mode & 0o077
  ) {
    throw new Error('Saved source staging is not privately owned.');
  }
  // A crashed attempt may have handed this tree to the runtime already. Take it
  // back before creating anything inside it; callers seal it again before a child
  // runs.
  await reclaimTreeFromRuntime(directory);
  for (const file of files) {
    signal.throwIfAborted();
    const target = join(directory, file.path);
    await mkdir(dirname(target), { mode: 0o700, recursive: true });
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      return null;
    });
    if (existing) {
      const source = await openCaptureFile(directory, file.path, file.bytes);
      try {
        if (sha256(await source.readFile()) !== file.sha256) {
          throw new Error('Previously staged source bytes changed.');
        }
      } finally {
        await source.close();
      }
      continue;
    }
    await transfer.grant(file.bytes, 1);
    const pending = join(dirname(target), '.saved-input-' + randomUUID() + '.pending');
    const output = await open(
      pending,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o440,
    );
    try {
      const source = await store.readVerified(
        { bucket, key: `${prefix}/objects/${file.sha256}`, ...file },
        signal,
      );
      try {
        await output.writeFile(source, { signal });
      } finally {
        source.destroy();
      }
      await output.chown(0, 2000);
      await output.sync();
      await link(pending, target);
      const folder = await open(
        dirname(target),
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    } finally {
      await output.close();
      await unlink(pending);
    }
  }
};

export const uploadCapturedFile = async (
  store: ObjectStore,
  bucket: string,
  transfer: {
    prefix: string;
    staging: string;
    grant: (bytes: number, operations: number) => Promise<void>;
  },
  directory: string,
  file: z.infer<typeof checkpointFileSchema>,
  signal: AbortSignal,
) => {
  const prefix = transfer.prefix;
  const staging = `${prefix}/staging/${transfer.staging}/${file.sha256}`;
  const handle = await openCaptureFile(directory, file.path, file.bytes);
  try {
    await transfer.grant(file.bytes * 2, 2);
    await store.writeStaging(
      { bucket, key: staging, ...file },
      handle.createReadStream({ autoClose: false }),
      signal,
    );
  } finally {
    await handle.close();
  }
  await transfer.grant(file.bytes * 3, 3);
  await store.seal({ bucket, key: `${prefix}/objects/${file.sha256}`, ...file }, staging, signal);
};
