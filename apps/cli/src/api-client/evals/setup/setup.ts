import { basename, dirname, join, resolve } from 'node:path';
import { realpath, unlink, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { CliError } from '../../../errors.ts';
import { toJsonValue } from '@malm/contracts';
import {
  evaluationSetupConfigSchema,
  evaluationWriteSchema,
  observationConnectionReference,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { loadAccount, accountArguments, accountOptionArguments } from '../../account.ts';
import { apiClientError, ApiHttpError } from '../../client.ts';
import { readLocalJson, optionalLocalJson, writeLocalJson } from '../../files/local.ts';
import {
  setupOperationSchema,
  setupOptionsSchema,
  evalLockSchema,
  inputInventorySchema,
} from './setup.schema.ts';
import {
  evalLockPath,
  evalPendingPath,
  prepareLockDirectory,
  applyConnectionPins,
  extractConnectionPins,
  withEvaluationLock,
} from './lock.ts';
import { openInputs } from './files.ts';
import {
  definitionMatches,
  jsonHash,
  readDefinition,
  readDefinitionArgv,
  scopeFor,
  syncDefinition,
} from './definition.ts';
import { uploadInputs } from './upload.ts';
import { attachSetupConnections } from '../../connections/setup.ts';
import { setupFailure, setupConflict } from './errors.ts';

const configureEvaluation = async (
  accountOptions: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof setupOptionsSchema>,
  interactive = false,
) => {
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
  const options = parsedOptions.data;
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
  const paths = [
    ...new Set([
      ...declaredInputs,
      ...(config.source?.kind === 'local' ? [config.source.path] : []),
    ]),
  ].sort();
  const files = await openInputs(directory, paths);
  let continuationOptions = await accountOptionArguments(accountOptions);
  let stage = 'authenticate';
  let retained = false;
  let deletedEvaluation = false;
  let connectionChecks: Record<string, string> = {};
  let activeInput: { path: string; index: number } | undefined;
  try {
    const account = await loadAccount(accountOptions),
      binding = scopeFor(account),
      lockScope = { origin: binding.origin, organization_id: binding.organization_id };
    continuationOptions = accountArguments(account);
    stage = 'read_lock';
    await prepareLockDirectory(directory);
    const lockState = await optionalLocalJson(lock, evalLockSchema);
    const previous = lockState?.entries.find(
      (entry) =>
        entry.origin === lockScope.origin &&
        entry.organization_id === lockScope.organization_id &&
        entry.config === configName,
    );
    let operation = await optionalLocalJson(pending, setupOperationSchema);
    retained = operation !== null;
    // Work on a deep copy so `config` stays the authored shape for verification and resume.
    let pinned = applyConnectionPins(
      structuredClone(config),
      previous ?? { connections: {}, observations: {} },
    );
    if (operation) {
      if (!options.resume) {
        throw new CliError({
          code: 'SETUP_RESUME_REQUIRED',
          message: 'An unfinished setup request is retained.',
          hint: `Repeat setup with --resume and the same inputs. Receipt: ${pending}`,
        });
      }
      if (
        jsonHash(lockScope) !==
          jsonHash({ origin: operation.origin, organization_id: operation.organization_id }) ||
        operation.config_path !== path ||
        (options.evaluation &&
          operation.evaluation_id &&
          options.evaluation !== operation.evaluation_id) ||
        operation.config.name !== definition.name ||
        jsonHash(config) !== jsonHash(operation.authored_config) ||
        jsonHash(operation.files) !== jsonHash(files.map((item) => item.descriptor))
      ) {
        throw new CliError({
          code: 'SETUP_SCOPE_INVALID',
          message: 'Resume requires the original account, configuration and input bytes.',
          hint: `Use the original API origin, profile, organization and config path, and restore the original eval.json and inputs. If an earlier Malm CLI started this setup with a form the current schema rejects, finish it with that CLI version, then run setup again. Receipt: ${pending}`,
        });
      }
      pinned = operation.config;
    } else {
      if (options.resume) {
        throw apiClientError(
          'SETUP_RECEIPT_MISSING',
          'There is no unfinished setup receipt to resume.',
        );
      }
      const id = options.evaluation ?? previous?.evaluation_id;
      if (previous && options.evaluation && options.evaluation !== previous.evaluation_id) {
        throw apiClientError(
          'SETUP_SCOPE_INVALID',
          'This configuration is already bound to a different evaluation.',
        );
      }
      // A locked evaluation the server no longer returns is a stale lock, not a bare 404.
      const current = id
        ? await readDefinition(account, id).catch((error: unknown) => {
            if (previous && error instanceof ApiHttpError && error.status === 404) {
              return null;
            }
            throw error;
          })
        : null;
      // Resolve the stored definition before any connection prompt so a conflict
      // fails without asking the user to rebind connections.
      if (
        previous &&
        (!current ||
          current.revision !== previous.revision ||
          jsonHash(current.config) !== previous.config_sha256)
      ) {
        deletedEvaluation = current === null;
        throw setupConflict(
          current
            ? 'The cloud revision or stored definition differs from this local lock entry. Read the newer cloud definition before updating.'
            : 'The locked evaluation no longer exists on the server.',
          {
            evaluationId: previous.evaluation_id,
            evaluationDeleted: deletedEvaluation,
            ...(current ? { nextArgv: readDefinitionArgv(account, previous.evaluation_id) } : {}),
          },
        );
      }
      connectionChecks = await attachSetupConnections(
        pinned,
        account,
        interactive && process.stdin.isTTY && process.stdout.isTTY,
        options.refreshConnections,
      );
      operation = setupOperationSchema.parse({
        schema_version: 1,
        ...lockScope,
        profile: binding.profile,
        config_path: path,
        config: pinned,
        authored_config: config,
        files: files.map((item) => item.descriptor),
        stage: 'definition',
        evaluation_id: id ?? null,
        expected_revision: current?.revision ?? null,
        upload_id: null,
      });
      if (current && definitionMatches(operation, current)) {
        operation.stage = 'inputs';
      }
      await writeLocalJson(pending, toJsonValue(operation), true);
      retained = true;
    }
    stage = 'save_definition';
    const saved = await syncDefinition(
      account,
      operation,
      options.resume,
      options.evaluation,
      previous === undefined,
    );
    operation = {
      ...operation,
      stage: 'inputs',
      evaluation_id: saved.id,
      expected_revision: saved.revision,
    };
    await writeLocalJson(pending, toJsonValue(operation));
    const reference = await uploadInputs(
      account,
      operation,
      files,
      async (id) => {
        operation.upload_id = id;
        await writeLocalJson(pending, toJsonValue(operation));
      },
      (next, input) => {
        stage = next;
        activeInput = input;
      },
    );
    stage = 'save_lock';
    activeInput = undefined;
    // eval.json is never rewritten; fail if it changed underneath setup.
    const current = await readLocalJson(path, evaluationSetupConfigSchema, 1024 ** 2);
    if (jsonHash(current) !== jsonHash(config)) {
      throw apiClientError(
        'LOCAL_FILE_CHANGED',
        'The configuration changed during setup; its cloud lock entry remains retained.',
      );
    }
    const entry = {
      ...lockScope,
      config: configName,
      evaluation_id: saved.id,
      revision: saved.revision,
      config_sha256: jsonHash(saved.config),
      input_reference: reference,
      files: operation.files,
      ...extractConnectionPins(saved.config),
    };
    // Read and write the lock under an exclusive guard so a concurrent setup for
    // another organization or configuration cannot interleave and drop an entry.
    await withEvaluationLock(lock, async () => {
      const latestLock = await optionalLocalJson(lock, evalLockSchema);
      const entries = (latestLock?.entries ?? []).filter(
        (existing) =>
          !(
            existing.origin === lockScope.origin &&
            existing.organization_id === lockScope.organization_id &&
            existing.config === configName
          ),
      );
      await writeLocalJson(lock, toJsonValue({ schema_version: 1, entries: [...entries, entry] }));
    });
    await unlink(pending);
    const folder = await open(dirname(lock), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
    return {
      evaluation_id: saved.id,
      organization_id: binding.organization_id,
      revision: saved.revision,
      config_path: path,
      lock_path: lock,
      input_reference: reference,
      files: operation.files,
      status: 'synchronized',
      ...(Object.values(pinned.env ?? {}).some((ref) => ref.kind === 'connection') ||
      observationConnectionReference(pinned).length > 0
        ? {
            connection_requirements: [
              ...Object.entries(pinned.env ?? {}).flatMap(([name, ref]) =>
                ref.kind === 'connection'
                  ? [
                      {
                        name: ref.name,
                        environment_variable: name,
                        pinned_revision: ref.revision ?? null,
                        check_status: connectionChecks[ref.name] ?? 'not_checked',
                        field: ref.field,
                        delivery: ref.file_path ? { file: ref.file_path } : { environment: name },
                        ...(ref.id
                          ? {}
                          : {
                              next_action: {
                                argv: [
                                  'malm',
                                  ...continuationOptions,
                                  'connections',
                                  'add',
                                  ref.name,
                                  '--field',
                                  ref.field,
                                  '--destination',
                                  pinned.interface.kind === 'mcp-http'
                                    ? new URL(pinned.interface.url).origin
                                    : 'HTTPS_ORIGIN_REQUIRED',
                                  '--secret-stdin',
                                ],
                              },
                            }),
                      },
                    ]
                  : [],
              ),
              ...observationConnectionReference(pinned).flatMap((ref) => [
                {
                  name: ref.name,
                  environment_variable: 'observation.read_connection',
                  pinned_revision: ref.revision ?? null,
                  check_status: connectionChecks[ref.name] ?? 'not_checked',
                  field: ref.field,
                  delivery: { observation: 'linear_mtest_update' },
                  ...(ref.id
                    ? {}
                    : {
                        next_action: {
                          argv: [
                            'malm',
                            ...continuationOptions,
                            'connections',
                            'add',
                            ref.name,
                            '--field',
                            ref.field,
                            '--destination',
                            'https://api.linear.app',
                            '--secret-stdin',
                          ],
                        },
                      }),
                },
              ]),
            ],
          }
        : {}),
    };
  } catch (error) {
    throw setupFailure(error, {
      stage,
      config: path,
      ...(retained ? { pending } : {}),
      argv: [
        'malm',
        ...continuationOptions,
        'eval',
        'setup',
        '--config',
        path,
        ...declaredInputs.flatMap((input) => ['--input', input]),
        // A deleted evaluation cannot be updated; the recovery creates a new one.
        ...(options.evaluation && !deletedEvaluation ? ['--evaluation', options.evaluation] : []),
      ],
      ...(activeInput ? { input: activeInput.path, index: activeInput.index } : {}),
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
