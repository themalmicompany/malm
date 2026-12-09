import { constants } from 'node:fs';
import { open, lstat, mkdir, readdir, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { inputPathSchema } from '@malm/eval-contracts';

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

const capturePathParts = (directory: string, path: string) => {
  inputPathSchema.parse(path.startsWith('files/') ? path.slice('files/'.length) : path);
  if (resolve(directory) !== directory) {
    throw new Error('Capture directory must be an absolute normalized path.');
  }
  const parts = [...directory.split('/').filter(Boolean), ...path.split('/')];
  const name = parts.pop();
  if (!name) {
    throw new Error('Capture file name is missing.');
  }
  return { parts, name };
};

/** Descriptor-relative lookups cannot follow paths outside the captured inventory. */
export const openCaptureFile = async (directory: string, path: string, bytes: number) => {
  const { parts, name } = capturePathParts(directory, path);
  let parent = await open('/', directoryFlags);
  try {
    for (const part of parts) {
      const next = await open(`/proc/self/fd/${String(parent.fd)}/${part}`, directoryFlags);
      await parent.close();
      parent = next;
    }
    const file = await open(
      `/proc/self/fd/${String(parent.fd)}/${name}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size !== bytes) {
        throw new Error('Capture file differs from its declared inventory.');
      }
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  } finally {
    await parent.close();
  }
};

/** The vault prevents runtime users from changing files after the collector stops. */
export const captureVault = async (root: string) => {
  const vault = join(root, 'capture');
  await mkdir(vault, { mode: 0o700, recursive: true });
  const owner = await lstat(vault);
  if (!owner.isDirectory() || owner.isSymbolicLink() || owner.uid !== 0 || owner.mode & 0o077) {
    throw new Error('Capture vault is not privately owned.');
  }
  return vault;
};

/** Makes a staged capture tree read-only and durable before it takes custody. */
export const sealCaptureTree = async (path: string): Promise<void> => {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      await sealCaptureTree(join(path, entry.name));
    }
  }
  const handle = await open(path, directoryFlags);
  try {
    await handle.chmod(0o500);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

export const takeCaptureCustody = async (root: string, source: string, owner = 2000) => {
  const vault = await captureVault(root);
  const info = await lstat(source);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== owner || info.mode & 0o222) {
    throw new Error('Capture output is not a sealed runtime directory.');
  }
  const destination = join(vault, 'sealed');
  await rename(source, destination);
  const directory = await open(vault, directoryFlags);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  return destination;
};
