import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { inputPathSchema, pluginDotNames } from '@malm/eval-contracts';
import { CliError } from '../../../errors.ts';

/**
 * List the files of a plugin folder as input paths. Links are refused so nothing
 * outside the folder is uploaded; dependencies, Git data and other hidden files are skipped.
 */
export const pluginFolderInputs = async (directory: string, path: string) => {
  const root = await realpath(directory);
  const invalid = () =>
    new CliError({
      code: 'INPUT_PATH_INVALID',
      message: `Plugin folder ${path} must be a real directory inside the configuration directory, without links.`,
      hint: 'Set source.path to the plugin folder relative to eval.json, then repeat setup.',
    });
  if (!inputPathSchema.safeParse(path).success) {
    throw invalid();
  }
  let current = root;
  for (const segment of path.split('/')) {
    current = join(current, segment);
    const info = await lstat(current).catch(() => {
      throw invalid();
    });
    // lstat reports a link as a link, never as a directory.
    if (!info.isDirectory()) {
      throw invalid();
    }
  }
  const paths: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    for (const name of (await readdir(join(root, relative))).sort()) {
      if (name === 'node_modules' || (name.startsWith('.') && !pluginDotNames.has(name))) {
        continue;
      }
      const child = `${relative}/${name}`;
      const info = await lstat(join(root, child));
      if (info.isSymbolicLink()) {
        throw new CliError({
          code: 'INPUT_PATH_INVALID',
          message: `Plugin file ${child} is a link, which setup does not follow.`,
          hint: 'Replace the link with the real file or directory, then repeat setup.',
        });
      }
      if (info.isDirectory()) {
        await walk(child);
      } else {
        paths.push(child);
      }
    }
  };
  await walk(path);
  return paths;
};
