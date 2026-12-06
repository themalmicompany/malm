import { execFile } from 'node:child_process';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { packResultSchema } from './npm-package.schema.ts';
import type { EvalConfig } from '@malm/eval-contracts';
import { isWindows, npmCommand } from '@malm/os-compat';
import { prepareNpmCandidate } from './prepare-package-archive.ts';
import { preparePlugin } from '../../plugins/prepare-plugin.ts';

const execute = promisify(execFile);

export const prepareNpmPackage = async (input: {
  preparationDirectory: string;
  config: EvalConfig;
  environment?: NodeJS.ProcessEnv;
}) => {
  if (input.config.source?.kind !== 'npm') {
    throw new Error('Expected an npm registry source.');
  }
  const source = input.config.source;
  let output: string;
  try {
    const result = await execute(
      ...npmCommand([
        'pack',
        `${source.package}@${source.version}`,
        '--json',
        '--ignore-scripts',
        '--registry=https://registry.npmjs.org',
        `--userconfig=${isWindows ? 'NUL' : '/dev/null'}`,
        `--globalconfig=${join(input.preparationDirectory, 'global.npmrc')}`,
        ...(source.package.startsWith('@')
          ? [
              `--${source.package.slice(0, source.package.indexOf('/'))}:registry=https://registry.npmjs.org`,
            ]
          : []),
        '--pack-destination',
        input.preparationDirectory,
      ]),
      { cwd: input.preparationDirectory },
    );
    output = result.stdout;
  } catch {
    throw new Error(
      `Could not download public npm package ${source.package}@${source.version}. Check the package name, exact published version and network access, then retry setup. Private registries are not supported by this source handler.`,
    );
  }
  let filename: string;
  try {
    filename = packResultSchema.parse(JSON.parse(output))[0].filename;
  } catch {
    throw new Error(
      'npm pack did not return one valid archive filename. Check the installed npm version and retry setup. No candidate was prepared.',
    );
  }
  await rename(
    join(input.preparationDirectory, filename),
    join(input.preparationDirectory, 'candidate.tgz'),
  );
  return input.config.interface.kind === 'plugin'
    ? preparePlugin(input)
    : prepareNpmCandidate(input);
};
