import { basename, dirname, join, resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import { CliError } from '../../../errors.ts';
import { evaluationSetupConfigSchema, evaluationWriteSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { apiClientError } from '../../client.ts';
import { readLocalJson } from '../../files/local.ts';
import { setupOptionsSchema, inputInventorySchema } from './setup.schema.ts';
import { evalLockPath, evalPendingPath } from './lock.ts';
import { pluginFolderInputs } from './plugin-folder.ts';

export type SetupOptions = z.infer<typeof setupOptionsSchema>;
export type SetupConfig = z.infer<typeof evaluationSetupConfigSchema>;
export type SetupSource = Awaited<ReturnType<typeof readSetupSource>>;

export const parseSetupOptions = (raw: z.input<typeof setupOptionsSchema>) => {
  const parsedOptions = setupOptionsSchema.safeParse(raw);
  if (!parsedOptions.success) {
    throw new CliError({
      code: 'SETUP_OPTIONS_INVALID',
      message: 'Setup options are invalid. Use either repeated --input or one --input-manifest.',
      hint: 'Run malm eval setup --help, correct the selected options, then repeat setup.',
      details: {
        stage: 'validate_options',
        fields: parsedOptions.error.issues.map((issue) => ({
          path: issue.path.map(String),
          code: issue.code,
        })),
      },
    });
  }
  return parsedOptions.data;
};

/** Reads eval.json and the declared inputs beside it, before any account or network work. */
export const readSetupSource = async (options: SetupOptions) => {
  const selected = resolve(options.config ?? 'eval.json');
  const directory = await realpath(dirname(selected)).catch(() => {
      throw new CliError({
        code: 'SETUP_DIRECTORY_UNAVAILABLE',
        message: 'The configuration directory does not exist or cannot be read.',
        hint: 'Create the directory and eval.json, or select an existing configuration with --config.',
        details: { stage: 'read_configuration', config_path: selected },
      });
    }),
    path = join(directory, basename(selected)),
    configName = basename(path);
  const lock = evalLockPath(directory),
    pending = evalPendingPath(directory, configName);
  const config = await readLocalJson(path, evaluationSetupConfigSchema, 1024 ** 2);
  const definition = evaluationWriteSchema.parse({ config });
  const declaredInputs = options.inputManifest
    ? (await readLocalJson(resolve(options.inputManifest), inputInventorySchema)).files
    : options.input;
  if (Buffer.byteLength(JSON.stringify(definition)) > 1024 ** 2) {
    throw apiClientError('SETUP_TOO_LARGE', 'The evaluation definition exceeds 1 MiB.');
  }
  return { directory, path, configName, lock, pending, config, definition, declaredInputs };
};

/** The relative paths setup uploads: declared inputs plus a local source. */
/** Declared inputs plus the local source: one executable, or every file of a plugin folder. */
export const inputPaths = async (
  directory: string,
  declaredInputs: string[],
  config: SetupConfig,
) =>
  [
    ...new Set([
      ...declaredInputs,
      ...(config.source?.kind !== 'local'
        ? []
        : config.interface.kind === 'plugin'
          ? await pluginFolderInputs(directory, config.source.path)
          : [config.source.path]),
    ]),
  ].sort();
