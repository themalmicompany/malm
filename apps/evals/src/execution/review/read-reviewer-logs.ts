import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveEvidencePath } from '../../evidence/utils/read-evidence-file.ts';

/** Reviewer-written paths are untrusted even after the container exits. */
export const readReviewerLogs = async (review: string) => {
  const root = await realpath(review);
  const directory = join(root, 'logs');
  const metadata = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (!metadata) {
    return [];
  }
  if (!metadata.isDirectory() || (await resolveEvidencePath(root, 'logs')) !== directory) {
    throw new Error('Reviewer logs must be a regular directory inside reviewer scratch.');
  }
  const names = await readdir(directory);
  if (names.length > 128) {
    throw new Error('Reviewer log count exceeds the supported capture budget.');
  }
  let remaining = 16 * 1024 * 1024;
  const logs: string[] = [];
  for (const name of names.sort()) {
    const file = join(directory, name);
    const entry = await lstat(file);
    if (
      !entry.isFile() ||
      (await resolveEvidencePath(directory, name)) !== file ||
      entry.size > remaining
    ) {
      throw new Error('Reviewer log is unsafe or exceeds the supported capture budget.');
    }
    const bytes = await readFile(file);
    remaining -= bytes.length;
    if (remaining < 0) {
      throw new Error('Reviewer logs exceed the supported capture budget.');
    }
    logs.push(bytes.toString('utf8'));
  }
  return logs;
};
