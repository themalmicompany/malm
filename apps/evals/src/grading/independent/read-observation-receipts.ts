import { readFile } from 'node:fs/promises';
import { parseJson } from '@malm/contracts';
import { mtestObservationEvidencePaths } from '@malm/eval-contracts';
import { resolveEvidencePath } from '../../evidence/utils/read-evidence-file.ts';

/**
 * The controller places byte copies of the sealed receipts at fixed paths inside the
 * frozen evidence directory. A missing or unreadable copy yields nothing: the caller
 * keeps the frozen finding rather than inventing a verdict.
 */
export const readObservationReceipts = async (directory: string, snapshotPath: string) => {
  const paths = mtestObservationEvidencePaths(snapshotPath);
  try {
    const [before, after] = await Promise.all([
      readFile(await resolveEvidencePath(directory, paths.before)),
      readFile(await resolveEvidencePath(directory, paths.after)),
    ]);
    return {
      before: parseJson(before.toString('utf8')),
      after: parseJson(after.toString('utf8')),
    };
  } catch {
    return undefined;
  }
};
