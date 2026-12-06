import { mkdir, lstat, readdir } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import type { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { preparationOwnerSchema } from '../../prepare.schema.ts';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { privateResourceDirectory, readResourceFile, sealResourceFile } from '../resource-files.ts';
import { syncDirectory } from '../../../storage/io/atomic-file.ts';
import {
  containerIntentSchema,
  containerCreatedSchema,
  containerRunningSchema,
  containerAuthorizedSchema,
  containerRemovedSchema,
  containerFenceSchema,
  OwnedContainerError,
} from './containers.schema.ts';
import { errorCode } from '@malm/os-compat';

export { sealResourceFile as sealContainerFact } from '../resource-files.ts';
export const containersDirectory = (preparation: PreparationOptions) =>
  join(dirname(preparation.directory), `${basename(preparation.directory)}.containers`);
export const verifyPreparationOwner = async (preparation: PreparationOptions) => {
  await privateResourceDirectory(preparation.directory);
  const owner = await readResourceFile(
    join(preparation.directory, 'preparation-owner.json'),
    preparationOwnerSchema,
  );
  if (
    canonicalJson(toJsonValue(owner.value)).hash !==
    canonicalJson(toJsonValue({ ...preparation, schema_version: 1 })).hash
  ) {
    throw new OwnedContainerError('OWNED_CONTAINER_INVALID');
  }
};
export const unfenced = async (preparation: PreparationOptions) => {
  try {
    await lstat(join(containersDirectory(preparation), 'fence.json'));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return;
    }
    throw error;
  }
  throw new OwnedContainerError('OWNED_CONTAINER_HELD');
};
export const allocateContainerOperation = async (preparation: PreparationOptions) => {
  await verifyPreparationOwner(preparation);
  await unfenced(preparation);
  const base = containersDirectory(preparation);
  try {
    await mkdir(base, { mode: 0o700 });
    await syncDirectory(dirname(base));
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error;
    }
  }
  await privateResourceDirectory(base);
  const operation = randomUUID(),
    directory = join(base, operation);
  await mkdir(directory, { mode: 0o700 });
  await syncDirectory(base);
  return {
    operation,
    directory,
    name: `malm-prep-${preparation.owner.execution_id}-${String(preparation.owner.owner_epoch)}-${operation}`,
  };
};
export const optionalFact = async <T extends z.ZodObject>(
  path: string,
  schema: T,
): Promise<{ value: z.infer<T>; sha256: string } | null> => {
  try {
    return await readResourceFile(path, schema);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
};
export const readOperation = async (preparation: PreparationOptions, directory: string) => {
  await privateResourceDirectory(directory);
  if (
    dirname(directory) !== containersDirectory(preparation) ||
    !/^[a-f0-9-]{36}$/u.test(basename(directory))
  ) {
    throw new OwnedContainerError('OWNED_CONTAINER_INVALID');
  }
  const intent = await readResourceFile(join(directory, 'intent.json'), containerIntentSchema);
  const created = await optionalFact(join(directory, 'created.json'), containerCreatedSchema);
  const running = await optionalFact(join(directory, 'running.json'), containerRunningSchema);
  const authorized = await optionalFact(
    join(directory, 'authorized.json'),
    containerAuthorizedSchema,
  );
  const removed = await optionalFact(join(directory, 'removed.json'), containerRemovedSchema);
  if (
    intent.value.preparation_sha256 !== canonicalJson(toJsonValue(preparation)).hash ||
    intent.value.operation_id !== basename(directory) ||
    intent.value.name !==
      `malm-prep-${preparation.owner.execution_id}-${String(preparation.owner.owner_epoch)}-${basename(directory)}` ||
    (created &&
      (created.value.intent_sha256 !== intent.sha256 ||
        created.value.spec_sha256 !== intent.value.spec_sha256)) ||
    (running &&
      (!created ||
        running.value.created_sha256 !== created.sha256 ||
        running.value.cgroup !==
          `${intent.value.cgroup}/docker-${created.value.container_id}.scope` ||
        running.value.process.boot_id !== intent.value.controller.boot_id)) ||
    (authorized && (!created || authorized.value.created_sha256 !== created.sha256)) ||
    (removed &&
      (!created ||
        removed.value.created_sha256 !== created.sha256 ||
        removed.value.container_id !== created.value.container_id ||
        removed.value.running_sha256 !== (running?.sha256 ?? null) ||
        removed.value.start_authorized !== Boolean(authorized)))
  ) {
    throw new OwnedContainerError('OWNED_CONTAINER_HELD');
  }
  return { intent, created, running, authorized, removed };
};
export const fenceContainers = async (preparation: PreparationOptions) => {
  await verifyPreparationOwner(preparation);
  const base = containersDirectory(preparation);
  try {
    await mkdir(base, { mode: 0o700 });
    await syncDirectory(dirname(base));
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error;
    }
  }
  await privateResourceDirectory(base);
  const path = join(base, 'fence.json');
  const value = {
    schema_version: 1 as const,
    preparation_sha256: canonicalJson(toJsonValue(preparation)).hash,
  };
  const existing = await optionalFact(path, containerFenceSchema);
  if (existing) {
    if (existing.value.preparation_sha256 !== value.preparation_sha256) {
      throw new OwnedContainerError('OWNED_CONTAINER_HELD');
    }
  } else {
    await sealResourceFile(path, containerFenceSchema, value);
  }
  return (await readdir(containersDirectory(preparation))).filter((name) => name !== 'fence.json');
};
