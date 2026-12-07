import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { OwnedContainerError } from '../../containers/containers.schema.ts';
import type { scratchIntentSchema } from './scratch.schema.ts';

export const scratchPaths = (directory: string) => ({
  image: join(directory, 'scratch.ext4'),
  mountpoint: join(directory, 'scratch'),
});
export const scratchUnit = (operation: string) =>
  `malmscratch${operation.replaceAll('-', '')}.service`;
export const scratchHeld = () => new OwnedContainerError('OWNED_CONTAINER_HELD');
export const fileIdentity = async (path: string) => {
  const info = await lstat(path, { bigint: true });
  return { device: info.dev.toString(), inode: info.ino.toString() };
};
export const verifyScratchImage = async (
  directory: string,
  intent: z.infer<typeof scratchIntentSchema>,
) => {
  const path = scratchPaths(directory).image;
  const info = await lstat(path);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== 0 ||
    info.mode & 0o077 ||
    info.size !== intent.bytes ||
    canonicalJson(toJsonValue(await fileIdentity(path))).hash !==
      canonicalJson(toJsonValue(intent.image)).hash
  ) {
    throw scratchHeld();
  }
};
