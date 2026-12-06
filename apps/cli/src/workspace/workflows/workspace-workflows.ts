import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

import { pathExists } from '../../files.ts';
import { workspaceLayout } from '../workspace-layout.ts';

const execute = promisify(execFile);

const gitRoot = async (directory: string): Promise<string | undefined> => {
  try {
    const result = await execute('git', ['-C', directory, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
    });
    return await realpath(result.stdout.trim());
  } catch {
    return undefined;
  }
};

/** Discover the nearest parent workspace, stopping at the Git root when one exists. */
const discoverWorkspaceRoot = async (start = process.cwd()): Promise<string | undefined> => {
  let current = await realpath(resolve(start));
  const boundary = await gitRoot(current);
  for (;;) {
    if (await pathExists(workspaceLayout(current).metadata)) {
      return current;
    }
    if (current === boundary) {
      return undefined;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
};

/** Find the workspace root from an explicit directory, or discover it from the current directory. */
export const findWorkspaceRoot = async (projectDir?: string): Promise<string | undefined> =>
  projectDir ? resolve(projectDir) : await discoverWorkspaceRoot();
