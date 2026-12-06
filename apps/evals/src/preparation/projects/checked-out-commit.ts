import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Resolve a checkout's HEAD (a detached SHA or a symbolic ref) to its commit ID. */
export const readCheckedOutCommit = async (gitDirectory: string): Promise<string> => {
  const head = (await readFile(join(gitDirectory, 'HEAD'), 'utf8')).trim();
  return head.startsWith('ref: ')
    ? (await readFile(join(gitDirectory, head.slice('ref: '.length)), 'utf8')).trim()
    : head;
};
