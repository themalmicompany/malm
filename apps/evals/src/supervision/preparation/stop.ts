import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import { preparationSliceName } from '../../preparation/docker/scope.ts';
import type { z } from 'zod';
import { preparationOptionsFromRequest } from '@malm/eval-contracts';
import type { workerPreparationRequestSchema } from '@malm/eval-contracts';
import { processStillRunning } from '../../runtime/linux-process.ts';
import { readScopedLaunch } from '../process/launch.ts';
import { executionUnit } from '../process/scope.ts';
import { recoverScopedLaunchStop } from '../process/recovery.ts';

/** Recover only the original dead coordinator's launch; never issue another build. */
export const stopPreparationRequest = async (
  request: z.infer<typeof workerPreparationRequestSchema>,
  release: string,
  logDirectory: string,
) => {
  const preparation = preparationOptionsFromRequest(request);
  const unit = executionUnit(request.execution_id, request.owner_epoch, 'prepare');
  const directory = join(logDirectory, 'launch');
  const facts = await readScopedLaunch(directory);
  const entry = join(release, 'dist/prepare.js');
  if (
    facts.intent.value.unit !== unit ||
    facts.intent.value.parent_slice !== preparationSliceName(preparation.owner) ||
    facts.intent.value.payload_sha256 !==
      sha256(Buffer.from(JSON.stringify(toJsonValue(request)))) ||
    canonicalJson(toJsonValue(facts.intent.value.resources)).hash !==
      canonicalJson(toJsonValue(preparation.resources)).hash ||
    facts.intent.value.entry !== entry ||
    facts.intent.value.entry_sha256 !== sha256(await readFile(entry)) ||
    !facts.scope ||
    (await processStillRunning(facts.intent.value.controller))
  ) {
    throw new Error('Preparation recovery cannot establish the original dead coordinator.');
  }
  await recoverScopedLaunchStop(
    directory,
    facts,
    `/${preparationSliceName(preparation.owner)}/${unit}`,
  );
};
