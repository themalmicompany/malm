import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { PreparationOptions } from '../../preparation/prepare.schema.ts';
import { containersDirectory } from '../../preparation/docker/containers/journal.ts';
import {
  privateResourceDirectory,
  resourceDirectory,
} from '../../preparation/docker/resource-files.ts';
import { closePreparationSlice } from '../../preparation/docker/resources.ts';
import { executionUnit, taskUnitAbsent } from '../process/scope.ts';
import { errorCode } from '@malm/os-compat';

const assertAbsent = async (path: string) => {
  try {
    await lstat(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return;
    }
    throw error;
  }
  throw new Error('Preparation created work or container state; preserve ownership.');
};

/** The launch directory is created before the missing entry is read and before child launch. */
export const closeBeforePreparationLaunch = async (options: PreparationOptions) => {
  const facts = resourceDirectory(options);
  const launcher = join(facts, 'launch');
  const inner = join(launcher, 'launch');
  for (const directory of [facts, launcher, inner]) {
    await privateResourceDirectory(directory);
  }
  if ((await readdir(inner)).length !== 0) {
    throw new Error('Preparation inner launch has evidence; preserve its original recovery path.');
  }
  await assertAbsent(options.directory);
  await assertAbsent(containersDirectory(options));
  await taskUnitAbsent(
    executionUnit(options.owner.execution_id, options.owner.owner_epoch, 'prepare'),
  );
  return (await closePreparationSlice(options)).value;
};
