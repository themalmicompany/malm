import { constants } from 'node:fs';
import { open, mkdir, rename, readdir, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { v4 as randomUUID } from 'uuid';
import { inputPathSchema } from '@malm/eval-contracts';
import { CaptureError } from './capture.schema.ts';
import { errorCode } from '@malm/os-compat';

export const digest = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
const incomplete = () => new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

// Linux directory descriptors anchor every lookup, including concurrent path replacements.
export const anchored = async (path: string) => {
  if (process.platform !== 'linux' || resolve(path) !== path) {
    throw incomplete();
  }
  let handle = await open('/', directoryFlags);
  try {
    for (const part of path.split('/').filter(Boolean)) {
      const next = await open(`/proc/self/fd/${String(handle.fd)}/${part}`, directoryFlags);
      await handle.close();
      handle = next;
    }
    return handle;
  } catch {
    await handle.close();
    throw incomplete();
  }
};

export const reader = async (directory: string, secrets: string[]) => {
  const root = await anchored(directory);
  const needles = secrets
    .filter(Boolean)
    .flatMap((secret) => [
      secret,
      JSON.stringify(secret).slice(1, -1),
      encodeURIComponent(secret),
      secret
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;'),
    ])
    .map((secret) => Buffer.from(secret));
  const parent = async (path: string) => {
    inputPathSchema.parse(path);
    const parts = path.split('/');
    const name = parts.pop();
    if (!name) {
      throw incomplete();
    }
    let handle = await open(`/proc/self/fd/${String(root.fd)}/.`, directoryFlags);
    try {
      for (const part of parts) {
        const next = await open(`/proc/self/fd/${String(handle.fd)}/${part}`, directoryFlags);
        await handle.close();
        handle = next;
      }
      return { handle, name };
    } catch (error) {
      await handle.close();
      throw error;
    }
  };
  return {
    close: () => root.close(),
    read: async (
      path: string,
      optional: boolean | 'diagnostic' = false,
    ): Promise<Buffer | null> => {
      let folder: Awaited<ReturnType<typeof parent>> | undefined;
      let file: FileHandle | undefined;
      try {
        folder = await parent(path);
        file = await open(
          `/proc/self/fd/${String(folder.handle.fd)}/${folder.name}`,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        const before = await file.stat();
        if (!before.isFile()) {
          throw incomplete();
        }
        const body = Buffer.alloc(before.size);
        let offset = 0;
        while (offset < body.length) {
          const read = await file.read(body, offset, body.length - offset, offset);
          if (!read.bytesRead) {
            throw incomplete();
          }
          offset += read.bytesRead;
        }
        const after = await file.stat();
        if (
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ctimeMs !== after.ctimeMs
        ) {
          throw incomplete();
        }
        if (needles.some((needle) => body.includes(needle))) {
          if (optional === 'diagnostic') {
            return null;
          }
          throw incomplete();
        }
        return body;
      } catch (error) {
        if (optional && errorCode(error) === 'ENOENT') {
          return null;
        }
        throw incomplete();
      } finally {
        await file?.close();
        await folder?.handle.close();
      }
    },
    list: async (path: string): Promise<string[]> => {
      let folder: Awaited<ReturnType<typeof parent>> | undefined;
      let handle: FileHandle | undefined;
      try {
        folder = await parent(path);
        handle = await open(
          `/proc/self/fd/${String(folder.handle.fd)}/${folder.name}`,
          directoryFlags,
        );
        return (await readdir(`/proc/self/fd/${String(handle.fd)}`)).sort();
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          return [];
        }
        throw incomplete();
      } finally {
        await handle?.close();
        await folder?.handle.close();
      }
    },
  };
};

export const publishSpool = async (
  directory: string,
  files: Map<string, Buffer>,
  manifest: Buffer,
) => {
  const parent = await anchored(dirname(directory));
  const metadata = await parent.stat();
  if (metadata.uid !== process.getuid?.() || metadata.mode & 0o077) {
    await parent.close();
    throw incomplete();
  }
  const name = relative(dirname(directory), directory);
  if (!name || isAbsolute(name) || name.includes('/')) {
    await parent.close();
    throw incomplete();
  }
  const temporary = `.checkpoint-${randomUUID()}`;
  const base = `/proc/self/fd/${String(parent.fd)}`;
  const output = join(base, temporary);
  try {
    await mkdir(output, { mode: 0o700 });
    const contents = new Map<string, Buffer>(
      [...files].map(([path, body]) => [`files/${path}`, body]),
    );
    contents.set('manifest.json', manifest);
    for (const [path, body] of contents) {
      const target = join(output, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const file = await open(
        target,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o400,
      );
      try {
        await file.writeFile(body);
        await file.sync();
      } finally {
        await file.close();
      }
    }
    const seal = async (path: string): Promise<void> => {
      for (const item of await readdir(path, { withFileTypes: true })) {
        if (item.isDirectory()) {
          await seal(join(path, item.name));
        }
      }
      const folder = await open(path, directoryFlags);
      try {
        await folder.chmod(0o500);
        await folder.sync();
      } finally {
        await folder.close();
      }
    };
    await seal(output);
    // Directory rename cannot replace a nonempty checkpoint. It also recovers
    // an empty reservation left by releases that reserved the name first.
    await rename(output, join(base, name));
    await parent.sync();
  } finally {
    try {
      await rm(output, { recursive: true, force: true });
    } finally {
      await parent.close();
    }
  }
};
