import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { enoentErrorSchema } from './trial-storage.schema.ts';
import { trialRecordSchema, type TrialRecord } from '@malm/eval-contracts';
import { atomicFile, durableDirectory } from './io/atomic-file.ts';

export const trialAttemptDirectory = (
  directory: string,
  trial: Pick<TrialRecord, 'trial_id' | 'attempt'>,
) =>
  join(
    directory,
    'trials',
    trialRecordSchema.shape.trial_id.parse(trial.trial_id),
    'attempts',
    String(trialRecordSchema.shape.attempt.parse(trial.attempt)),
  );

export const saveTrialRecord = async (directory: string, record: TrialRecord): Promise<void> => {
  const parsed = trialRecordSchema.parse(record);
  const root = trialAttemptDirectory(directory, parsed);
  const attempts = await readdir(join(directory, 'trials', parsed.trial_id, 'attempts')).catch(
    (error) => {
      if (enoentErrorSchema.safeParse(error).success) {
        return [];
      }
      throw error;
    },
  );
  if (attempts.some((attempt) => Number(attempt) > parsed.attempt)) {
    throw new Error('A newer attempt exists. Previous attempt records are immutable.');
  }
  await durableDirectory(root);
  const path = join(root, 'trial.json');
  await atomicFile(path, `${JSON.stringify(parsed, null, 2)}\n`, true);
};

export const readTrialRecords = async (
  directory: string,
  selection?: Array<Pick<TrialRecord, 'trial_id' | 'attempt'>>,
): Promise<TrialRecord[]> => {
  const root = join(directory, 'trials');
  const ids =
    selection?.map((trial) => trial.trial_id) ??
    (await readdir(root).catch((error) => {
      if (enoentErrorSchema.safeParse(error).success) {
        return [];
      }
      throw error;
    }));
  return Promise.all(
    [...new Set(ids)].sort().map(async (id) => {
      trialRecordSchema.shape.trial_id.parse(id);
      const selected = selection?.find((trial) => trial.trial_id === id);
      const numbers = selected
        ? [selected.attempt]
        : (await readdir(join(root, id, 'attempts'))).map((value) => {
            const number = Number(value);
            if (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(number)) {
              throw new Error(
                'Trial attempt directory has an invalid number. Preserve it for diagnosis.',
              );
            }
            return number;
          });
      const attempt = Math.max(...numbers);
      const path = join(
        trialAttemptDirectory(directory, { trial_id: id, attempt: attempt }),
        'trial.json',
      );
      const parsed = trialRecordSchema.parse(JSON.parse(await readFile(path, 'utf8')));
      if (parsed.trial_id !== id || parsed.attempt !== attempt) {
        throw new Error(
          'Trial record identity differs from its attempt directory. Preserve it for diagnosis.',
        );
      }
      return parsed;
    }),
  );
};
