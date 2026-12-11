import { CliError } from '../../../errors.ts';
import { toJsonValue } from '@malm/contracts';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { loadAccount, accountOptionArguments } from '../../account.ts';
import { apiClientError } from '../../client.ts';
import { writeLocalJson } from '../../files/local.ts';
import type { setupOptionsSchema } from './setup.schema.ts';
import { extractConnectionPins } from './lock.ts';
import { openInputs } from './files.ts';
import { jsonHash, syncDefinition } from './definition.ts';
import { uploadInputs } from './upload.ts';
import { setupFailure } from './errors.ts';
import { inputPaths, parseSetupOptions, readSetupSource } from './source.ts';
import { prepareOperation } from './operation.ts';
import type { SetupContext } from './operation.ts';
import { assertConfigUnchanged, commitLockEntry } from './commit.ts';
import { connectionRequirements } from './requirements.ts';
import { hasStarterPlaceholders } from './starter.ts';

const synchronize = async (context: SetupContext, accountOptions: AccountOptions) => {
  const { options, source, files, progress } = context;
  const account = await loadAccount(accountOptions);
  const prepared = await prepareOperation(context, account);
  let { operation } = prepared;
  progress.stage = 'save_definition';
  const saved = await syncDefinition(
    account,
    operation,
    options.resume,
    options.evaluation,
    prepared.previous === undefined,
  );
  operation = {
    ...operation,
    stage: 'inputs',
    evaluation_id: saved.id,
    expected_revision: saved.revision,
  };
  await writeLocalJson(source.pending, toJsonValue(operation));
  const reference = await uploadInputs(
    account,
    operation,
    files,
    async (id) => {
      operation.upload_id = id;
      await writeLocalJson(source.pending, toJsonValue(operation));
    },
    (next, input) => {
      progress.stage = next;
      progress.activeInput = input;
    },
  );
  progress.stage = 'save_lock';
  progress.activeInput = undefined;
  await assertConfigUnchanged(source);
  await commitLockEntry(source, {
    ...prepared.lockScope,
    config: source.configName,
    evaluation_id: saved.id,
    revision: saved.revision,
    config_sha256: jsonHash(saved.config),
    input_reference: reference,
    files: operation.files,
    ...extractConnectionPins(saved.config),
  });
  return {
    evaluation_id: saved.id,
    organization_id: prepared.binding.organization_id,
    revision: saved.revision,
    config_path: source.path,
    lock_path: source.lock,
    input_reference: reference,
    files: operation.files,
    status: 'synchronized',
    starter_placeholders: hasStarterPlaceholders(JSON.stringify(saved.config)),
    ...connectionRequirements({ ...progress, pinned: prepared.pinned }),
  };
};

const recoveryArgv = (context: SetupContext) => {
  const { options, source, progress } = context;
  return [
    'malm',
    ...progress.continuationOptions,
    'eval',
    'setup',
    '--config',
    source.path,
    ...source.declaredInputs.flatMap((input) => ['--input', input]),
    // A deleted evaluation cannot be updated; the recovery creates a new one.
    ...(options.evaluation && !progress.deletedEvaluation
      ? ['--evaluation', options.evaluation]
      : []),
  ];
};

type AccountOptions = z.infer<typeof accountOptionsSchema>;

const configureEvaluation = async (
  accountOptions: AccountOptions,
  raw: z.input<typeof setupOptionsSchema>,
  interactive = false,
) => {
  const options = parseSetupOptions(raw);
  const source = await readSetupSource(options);
  const files = await openInputs(
    source.directory,
    await inputPaths(source.directory, source.declaredInputs, source.config),
  );
  const context: SetupContext = {
    options,
    source,
    files,
    interactive,
    progress: {
      continuationOptions: await accountOptionArguments(accountOptions),
      stage: 'authenticate',
      retained: false,
      deletedEvaluation: false,
      connectionChecks: {},
      activeInput: undefined,
    },
  };
  try {
    return await synchronize(context, accountOptions);
  } catch (error) {
    const { progress } = context;
    throw setupFailure(error, {
      stage: progress.stage,
      config: source.path,
      ...(progress.retained ? { pending: source.pending } : {}),
      argv: recoveryArgv(context),
      ...(progress.activeInput
        ? { input: progress.activeInput.path, index: progress.activeInput.index }
        : {}),
    });
  } finally {
    await Promise.all(files.map((item) => item.file.close()));
  }
};

export const setupEvaluation: typeof configureEvaluation = async (...args) => {
  try {
    return await configureEvaluation(...args);
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw apiClientError(
      'SETUP_INPUT_INVALID',
      'Could not read a valid eval.json and explicit input files. Check paths, byte limits and named secret references.',
    );
  }
};
