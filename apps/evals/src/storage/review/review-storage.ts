import { v4 as randomUUID } from 'uuid';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { reviewAttemptSchema, type ReviewAttempt } from '@malm/eval-contracts';

/** The coordinator owns one attempt path; publish each complete state atomically. */
export const saveReviewAttempt = async (directory: string, attempt: ReviewAttempt) => {
  const parsed = reviewAttemptSchema.parse(attempt);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'attempt.json');
  const temporary = join(directory, `.attempt-${randomUUID()}.pending`);
  await writeFile(temporary, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
  return path;
};
