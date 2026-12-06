import { join } from 'node:path';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { preparationOptionsSchema } from '../prepare.schema.ts';
import type { PreparationOptions } from '../prepare.schema.ts';
import { observePreparationSlice, closePreparationSlice } from './resources.ts';
import {
  resourceDirectory,
  readResourceFile,
  optionalResourceFile,
  sealResourceFile,
} from './resource-files.ts';
import { reconcileOwnedPreparationContainers } from './containers/reconcile.ts';
import { containersDirectory } from './containers/journal.ts';
import { processIdentity } from '../../runtime/linux-process.ts';
import { containerFenceSchema } from './containers/containers.schema.ts';
import { preparationDrainedSchema, preparationFinishedSchema } from './context.schema.ts';
import { preparationResourceStoppedSchema } from './resources.schema.ts';

const discardBuildContexts = async (directory: string) => {
  const root = join(directory, '.oci-build-contexts');
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    },
  );
  if (entries.length === 0) {
    return;
  }
  if ((await realpath(root)) !== root || (await lstat(root)).uid !== 0) {
    throw new Error('Unsafe preparation build context directory.');
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (
      !entry.isDirectory() ||
      !/^image-[a-z0-9_]+$/u.test(entry.name) ||
      (await lstat(path)).uid !== 0
    ) {
      throw new Error('Unsafe preparation build context export.');
    }
    await rm(join(path, 'layout'), { recursive: true, force: true });
    await rm(join(path, 'image.tar'), { force: true });
  }
};

export const finishPreparationDocker = async (input: PreparationOptions) => {
  const preparation = preparationOptionsSchema.parse(input);
  const directory = resourceDirectory(preparation);
  const saved = await optionalResourceFile(
    join(directory, 'finished.json'),
    preparationFinishedSchema,
  );
  const closed = await optionalResourceFile(
    join(directory, 'stopped.json'),
    preparationResourceStoppedSchema,
  );
  if (saved && !closed) {
    throw new Error('Preparation completion stop evidence is absent.');
  }
  if (closed) {
    const stopped = await closePreparationSlice(preparation);
    const drained = await readResourceFile(
      join(directory, 'coordinator-drained.json'),
      preparationDrainedSchema,
    );
    const fence = await readResourceFile(
      join(containersDirectory(preparation), 'fence.json'),
      containerFenceSchema,
    );
    if (
      drained.value.preparation_sha256 !== canonicalJson(toJsonValue(preparation)).hash ||
      drained.value.fence_sha256 !== fence.sha256 ||
      drained.value.resource_active_sha256 !== stopped.value.active_sha256
    ) {
      throw new Error('Preparation completion receipt changed.');
    }
    const value = {
      schema_version: 1 as const,
      preparation_sha256: drained.value.preparation_sha256,
      drained_sha256: drained.sha256,
      stopped_sha256: stopped.sha256,
      operations: drained.value.removed_sha256.length + drained.value.create_not_issued.length,
    };
    if (saved && canonicalJson(toJsonValue(value)).hash !== saved.sha256) {
      throw new Error('Preparation completion receipt changed.');
    }
    if (!saved) {
      await sealResourceFile(join(directory, 'finished.json'), preparationFinishedSchema, value);
    }
    return {
      drained_sha256: value.drained_sha256,
      stopped_sha256: value.stopped_sha256,
      operations: value.operations,
    };
  }
  const resource = await observePreparationSlice(preparation);
  const reconciled = await reconcileOwnedPreparationContainers(preparation);
  if (!reconciled.parent_quiescent) {
    throw new Error('Preparation parent still has processes; resource ownership is held.');
  }
  await discardBuildContexts(preparation.directory);
  const fence = await readResourceFile(
    join(containersDirectory(preparation), 'fence.json'),
    containerFenceSchema,
  );
  const summary = {
    schema_version: 1 as const,
    preparation_sha256: canonicalJson(toJsonValue(preparation)).hash,
    resource_active_sha256: resource.active_sha256,
    fence_sha256: fence.sha256,
    removed_sha256: reconciled.removed
      .map((record) => canonicalJson(toJsonValue(record)).hash)
      .sort(),
    create_not_issued: reconciled.create_not_issued.toSorted(),
    child_operations_settled: true as const,
    node_scope_requires_stop: true as const,
  };
  const path = join(resourceDirectory(preparation), 'coordinator-drained.json');
  let drained = await optionalResourceFile(path, preparationDrainedSchema);
  if (drained) {
    if (
      canonicalJson(toJsonValue({ ...summary, controller: drained.value.controller })).hash !==
        drained.sha256 ||
      drained.value.controller.boot_id !== resource.active.boot_id
    ) {
      throw new Error('Preparation coordinator evidence changed.');
    }
  } else {
    drained = await sealResourceFile(path, preparationDrainedSchema, {
      ...summary,
      controller: await processIdentity(),
    });
  }
  const stopped = await closePreparationSlice(preparation);
  const result = {
    drained_sha256: drained.sha256,
    stopped_sha256: stopped.sha256,
    operations: reconciled.removed.length + reconciled.create_not_issued.length,
  };
  await sealResourceFile(join(directory, 'finished.json'), preparationFinishedSchema, {
    schema_version: 1,
    preparation_sha256: summary.preparation_sha256,
    ...result,
  });
  return result;
};
