import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { errorCode } from '@malm/os-compat';

const readEnvironmentFile = async (path: string): Promise<string> => {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 1024 * 1024) {
      throw new Error('Invalid environment file');
    }
    return await readFile(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return '';
    }
    throw new Error(
      `Cannot read ${path}. Use a regular readable file smaller than 1 MiB; symlinks are not supported.`,
      { cause: error },
    );
  }
};

/** Read the selected workflow only. Values are parsed as data, never executed as shell code. */
export const readWorkflowEnvironment = async (
  directory: string,
  environment: NodeJS.ProcessEnv = process.env,
) => {
  const path = join(directory, '.env');
  const fileValues = parseEnv(await readEnvironmentFile(path));
  return { path, fileValues, values: { ...fileValues, ...environment } };
};
