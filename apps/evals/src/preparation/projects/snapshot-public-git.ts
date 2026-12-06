import { lstat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readCheckedOutCommit } from './checked-out-commit.ts';
import { snapshotProject } from './snapshot-project.ts';

/**
 * Confirm the BuildKit-mounted checkout matches the pinned revision before any
 * file is snapshotted, and refuse submodules. A source that slipped past the
 * pinned context must not present a different tree.
 */
export const verifyPublicGitCheckout = async (
  root: string,
  revision: string,
  directory?: string,
): Promise<string> => {
  if (!/^[a-f0-9]{40}$/u.test(revision)) {
    throw new Error('The Git source revision must be a full commit ID.');
  }
  const commit = await readCheckedOutCommit(join(root, '.git'));
  if (commit !== revision) {
    throw new Error('The Git source checkout does not match the pinned revision.');
  }
  const submodules = await lstat(join(root, '.gitmodules')).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    },
  );
  if (submodules) {
    throw new Error('Git submodules are unsupported. Use a self-contained repository.');
  }
  let project = root;
  for (const part of directory?.split('/').filter(Boolean) ?? []) {
    project = join(project, part);
    if (!(await lstat(project)).isDirectory()) {
      throw new Error('The Git source directory must select an actual directory.');
    }
  }
  return project;
};

const [, , revision, directory, ...include] = process.argv;
if (import.meta.main) {
  const root = '/source';
  const project = await verifyPublicGitCheckout(root, revision ?? '', directory);
  const { sha256 } = await snapshotProject(project, include, '/selected');
  await writeFile('/project-sha256', sha256 + '\n', { flag: 'wx' });
}
