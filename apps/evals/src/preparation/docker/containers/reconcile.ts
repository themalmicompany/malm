import { closeBuilderScratch } from '../build/scratch/stop.ts';
import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { preparationOptionsSchema } from '../../prepare.schema.ts';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { containersDirectory, fenceContainers, readOperation, optionalFact } from './journal.ts';
import { processIdentity, processStillRunning } from '../../../runtime/linux-process.ts';
import {
  containerIssuedSchema,
  containerConflictSchema,
  OwnedContainerError,
} from './containers.schema.ts';
import { observePreparationSlice } from '../resources.ts';
import { stopOwnedContainerOperation } from './lifecycle.ts';
import { readContainer } from './engine.ts';
import { assertOwnedBuilderClientsSettled } from '../build/builder/client.ts';

export const reconcileOwnedPreparationContainers = async (input: PreparationOptions) => {
  const preparation = preparationOptionsSchema.parse(input),
    current = await processIdentity();
  const entries = await fenceContainers(preparation);
  const stopped = [],
    createNotIssued: string[] = [];
  for (const entry of entries) {
    if (!/^[a-f0-9-]{36}$/u.test(entry)) {
      throw new OwnedContainerError('OWNED_CONTAINER_HELD');
    }
    const directory = join(containersDirectory(preparation), entry),
      facts = await readOperation(preparation, directory);
    if (
      canonicalJson(toJsonValue(current)).hash !==
        canonicalJson(toJsonValue(facts.intent.value.controller)).hash &&
      (await processStillRunning(facts.intent.value.controller))
    ) {
      throw new OwnedContainerError('OWNED_CONTAINER_HELD');
    }
    if (await optionalFact(join(directory, 'conflict.json'), containerConflictSchema)) {
      throw new OwnedContainerError('OWNED_CONTAINER_HELD');
    }
    const issued = await optionalFact(join(directory, 'create-issued.json'), containerIssuedSchema);
    if (!issued) {
      try {
        await readContainer(facts.intent.value.name);
        throw new OwnedContainerError('OWNED_CONTAINER_HELD');
      } catch (error) {
        if (!(error instanceof OwnedContainerError) || error.status !== 404) {
          throw error;
        }
      }
      if (facts.intent.value.kind !== 'probe_v1') {
        await closeBuilderScratch(preparation, directory);
      }
      createNotIssued.push(entry);
      continue;
    }
    if (issued.value.intent_sha256 !== facts.intent.sha256) {
      throw new OwnedContainerError('OWNED_CONTAINER_HELD');
    }
    stopped.push(await stopOwnedContainerOperation(preparation, directory));
    if (facts.intent.value.kind !== 'probe_v1') {
      await assertOwnedBuilderClientsSettled(directory);
      await closeBuilderScratch(preparation, directory);
    }
  }
  return {
    removed: stopped,
    create_not_issued: createNotIssued,
    parent_quiescent: !(await observePreparationSlice(preparation)).populated,
  };
};
