import { lstat } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { preparationOwnerSchema } from '../../prepare.schema.ts';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { privateResourceDirectory, readResourceFile } from '../resource-files.ts';
import { OwnedContainerError } from './containers.schema.ts';
import { errorCode } from '@malm/os-compat';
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
