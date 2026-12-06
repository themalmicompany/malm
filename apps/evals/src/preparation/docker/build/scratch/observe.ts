import {
  diskCommand,
  readDiskUnit,
  readDiskMount,
  verifyDiskHelper,
} from '../../../../runtime/disk/host.ts';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { PreparationOptions } from '../../../prepare.schema.ts';
import { bootId } from '../../resources/manager.ts';
import { observePreparationSlice } from '../../resources.ts';
import { optionalFact, readOperation } from '../../containers/journal.ts';
import { processStillRunning, processIdentity } from '../../../../runtime/linux-process.ts';
import { OwnedContainerError } from '../../containers/containers.schema.ts';
import { readResourceFile } from '../../resource-files.ts';
import { scratchIntentSchema, scratchActiveSchema } from './scratch.schema.ts';

export const scratchPaths = (directory: string) => ({
  image: join(directory, 'scratch.ext4'),
  mountpoint: join(directory, 'scratch'),
});
export const scratchCommand = (directory: string, filesystem?: 'ext4') => {
  const paths = scratchPaths(directory);
  return diskCommand(paths.image, paths.mountpoint, filesystem);
};
export const scratchUnit = (operation: string) =>
  `malmscratch${operation.replaceAll('-', '')}.service`;
export const scratchHeld = () => new OwnedContainerError('OWNED_CONTAINER_HELD');
export const scratchDescription = (sha: string) => `Malm disk scratch ${sha}`;
export const fileIdentity = async (path: string) => {
  const info = await lstat(path, { bigint: true });
  return { device: info.dev.toString(), inode: info.ino.toString() };
};
export const readScratchUnit = readDiskUnit;
export const readScratchMount = (directory: string) =>
  readDiskMount(scratchPaths(directory).mountpoint);
export const scratchFacts = async (preparation: PreparationOptions, directory: string) => {
  const operation = await readOperation(preparation, directory);
  const intent = await readResourceFile(
    join(directory, 'scratch-intent.json'),
    scratchIntentSchema,
  );
  const current = await processIdentity();
  if (
    intent.value.container_intent_sha256 !== operation.intent.sha256 ||
    intent.value.resource_sha256 !== operation.intent.value.resource_sha256 ||
    canonicalJson(toJsonValue(intent.value.controller)).hash !==
      canonicalJson(toJsonValue(operation.intent.value.controller)).hash ||
    intent.value.unit !== scratchUnit(operation.intent.value.operation_id) ||
    intent.value.controller.boot_id !== (await bootId()) ||
    (canonicalJson(toJsonValue(current)).hash !==
      canonicalJson(toJsonValue(intent.value.controller)).hash &&
      (await processStillRunning(intent.value.controller)))
  ) {
    throw scratchHeld();
  }
  const resource = await observePreparationSlice(preparation);
  if (resource.active_sha256 !== intent.value.resource_sha256) {
    throw scratchHeld();
  }
  const active = await optionalFact(join(directory, 'scratch-active.json'), scratchActiveSchema);
  if (active && active.value.intent_sha256 !== intent.sha256) {
    throw scratchHeld();
  }
  return { intent, active, resource, operation };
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
export const verifyScratchUnit = async (
  directory: string,
  facts: Awaited<ReturnType<typeof scratchFacts>>,
) => {
  const paths = scratchPaths(directory);
  return verifyDiskHelper({
    unit: facts.intent.value.unit,
    description: scratchDescription(facts.intent.sha256),
    cgroup: `${facts.resource.active.cgroup}/${facts.intent.value.unit}`,
    boot_id: facts.intent.value.controller.boot_id,
    image: paths.image,
    mountpoint: paths.mountpoint,
    ...(facts.intent.value.filesystem ? { filesystem: facts.intent.value.filesystem } : {}),
    active: facts.active?.value ?? null,
  });
};
export const verifyScratchMount = async (
  directory: string,
  facts: Awaited<ReturnType<typeof scratchFacts>>,
) => {
  const mount = await readScratchMount(directory),
    paths = scratchPaths(directory);
  if (
    !mount ||
    mount.target !== paths.mountpoint ||
    mount.source !== paths.image ||
    mount.fstype !== (facts.intent.value.filesystem ?? 'fuse.ext4') ||
    !(
      facts.intent.value.filesystem
        ? ['rw', 'nosuid', 'nodev']
        : ['rw', 'nosuid', 'nodev', 'default_permissions', 'allow_other']
    ).every((flag) => mount.options.split(',').includes(flag)) ||
    (facts.active &&
      canonicalJson(toJsonValue(mount)).hash !==
        canonicalJson(toJsonValue(facts.active.value.mount)).hash)
  ) {
    throw scratchHeld();
  }
  return mount;
};
