import { dirname } from 'node:path';
import { unlink, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { toJsonValue } from '@malm/contracts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { apiClientError } from '../../client.ts';
import { readLocalJson, optionalLocalJson, writeLocalJson } from '../../files/local.ts';
import type { evalLockEntrySchema } from './setup.schema.ts';
import { evalLockSchema } from './setup.schema.ts';
import { withEvaluationLock } from './lock.ts';
import { jsonHash } from './definition.ts';
import type { SetupSource } from './source.ts';

type LockEntry = z.infer<typeof evalLockEntrySchema>;

export const assertConfigUnchanged = async (source: SetupSource) => {
  // eval.json is never rewritten; fail if it changed underneath setup.
  const current = await readLocalJson(source.path, evaluationSetupConfigSchema, 1024 ** 2);
  if (jsonHash(current) !== jsonHash(source.config)) {
    throw apiClientError(
      'LOCAL_FILE_CHANGED',
      'The configuration changed during setup; its cloud lock entry remains retained.',
    );
  }
};

// Read and write the lock under an exclusive guard so a concurrent setup for
// another organization or configuration cannot interleave and drop an entry.
const writeLockEntry = (lock: string, entry: LockEntry) =>
  withEvaluationLock(lock, async () => {
    const latestLock = await optionalLocalJson(lock, evalLockSchema);
    const entries = (latestLock?.entries ?? []).filter(
      (existing) =>
        !(
          existing.origin === entry.origin &&
          existing.organization_id === entry.organization_id &&
          existing.config === entry.config
        ),
    );
    await writeLocalJson(lock, toJsonValue({ schema_version: 1, entries: [...entries, entry] }));
  });

/** Records the synchronized entry in the lock, then drops the pending receipt durably. */
export const commitLockEntry = async (source: SetupSource, entry: LockEntry) => {
  await writeLockEntry(source.lock, entry);
  await unlink(source.pending);
  const folder = await open(dirname(source.lock), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
};
