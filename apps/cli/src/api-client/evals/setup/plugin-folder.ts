import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { excludedFromSnapshot, inputPathSchema, pluginDotNames } from '@malm/eval-contracts';
import { CliError } from '../../../errors.ts';
import { secretFile } from './files.ts';

/** Refuse a walked plugin file whose name setup cannot upload, naming the file. */
const uploadablePath = (path: string) => {
  if (!inputPathSchema.safeParse(path).success) {
    throw new CliError({
      code: 'INPUT_PATH_INVALID',
      message: `Plugin file ${path} has a name setup cannot upload. Each path segment must start with a letter or digit and use only letters, digits, ".", "_" and "-".`,
      hint: 'Rename the file or directory, or load the plugin from a git-repository source, then repeat setup.',
    });
  }
  if (secretFile(path)) {
    throw new CliError({
      code: 'INPUT_FORBIDDEN',
      message: `Plugin file ${path} has a credential-like name (auth, login, token, secret, cookie, credential or a key file), and setup never uploads those.`,
      hint: 'Rename or remove the file, or load the plugin from a git-repository source, then repeat setup.',
    });
  }
  return path;
};

/**
 * List the files of a plugin folder as input paths. Links are refused so nothing
 * outside the folder is uploaded; every name the snapshot excludes and other hidden files are skipped.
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
      if (excludedFromSnapshot(name) || (name.startsWith('.') && !pluginDotNames.has(name))) {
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
        paths.push(uploadablePath(child));
      }
    }
  };
  await walk(path);
  return paths;
};
