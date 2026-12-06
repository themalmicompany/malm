import { mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { z } from 'zod';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { privateResourceDirectory, readResourceFile } from '../resource-files.ts';
import { syncDirectory } from '../../../storage/io/atomic-file.ts';
import { verifyPreparationOwner } from '../containers/journal.ts';
import { errorCode } from '@malm/os-compat';
import {
  PreparationPodError,
  preparationPodCreatedSchema,
  preparationPodIntentSchema,
  preparationPodRemovedSchema,
} from './pods.schema.ts';
import { preparationPodOperationName } from './pod-spec.ts';

export { sealResourceFile as sealPreparationPodFile } from '../resource-files.ts';

const held = (detail: string) => new PreparationPodError('PREPARATION_POD_HELD', detail);

export const podsDirectory = (preparation: PreparationOptions) =>
  join(dirname(preparation.directory), `${basename(preparation.directory)}.pods`);

export const allocatePreparationPodOperation = async (
  preparation: PreparationOptions,
  operation = randomUUID(),
) => {
  await verifyPreparationOwner(preparation);
  const base = podsDirectory(preparation);
  try {
    await mkdir(base, { mode: 0o700 });
    await syncDirectory(dirname(base));
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error;
    }
  }
  await privateResourceDirectory(base);
  const directory = join(base, operation);
  await mkdir(directory, { mode: 0o700 });
  await syncDirectory(base);
  return {
    operation,
    directory,
    name: preparationPodOperationName(preparation.owner, operation),
  };
};

const optionalFact = async <T extends z.ZodObject>(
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

export const readPreparationPodOperation = async (
  preparation: PreparationOptions,
  directory: string,
) => {
  await privateResourceDirectory(directory);
  if (
    dirname(directory) !== podsDirectory(preparation) ||
    !/^[a-f0-9-]{36}$/u.test(basename(directory))
  ) {
    throw new PreparationPodError('PREPARATION_POD_INVALID', 'Pod operation directory is invalid.');
  }
  const intent = await readResourceFile(join(directory, 'intent.json'), preparationPodIntentSchema);
  const created = await optionalFact(join(directory, 'created.json'), preparationPodCreatedSchema);
  const removed = await optionalFact(join(directory, 'removed.json'), preparationPodRemovedSchema);
  if (
    intent.value.preparation_sha256 !== canonicalJson(toJsonValue(preparation)).hash ||
    intent.value.operation_id !== basename(directory) ||
    intent.value.name !== preparationPodOperationName(preparation.owner, basename(directory)) ||
    (created && created.value.intent_sha256 !== intent.sha256) ||
    (removed &&
      (!created ||
        removed.value.created_sha256 !== created.sha256 ||
        removed.value.uid !== created.value.uid))
  ) {
    throw held('Pod operation facts changed or belong to another preparation.');
  }
  return { intent, created, removed };
};
