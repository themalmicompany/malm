import { CliError } from '../../../errors.ts';
import { toJsonValue } from '@malm/contracts';
import type { EvalConfigDraft } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { loadAccount } from '../../account.ts';
import { accountArguments } from '../../account.ts';
import { apiClientError, ApiHttpError } from '../../client.ts';
import { optionalLocalJson, writeLocalJson } from '../../files/local.ts';
import type { evalLockEntrySchema } from './setup.schema.ts';
import { setupOperationSchema, evalLockSchema } from './setup.schema.ts';
import { prepareLockDirectory, applyConnectionPins } from './lock.ts';
import type { openInputs } from './files.ts';
import {
  definitionMatches,
  jsonHash,
  readDefinition,
  readDefinitionArgv,
  scopeFor,
} from './definition.ts';
import { attachSetupConnections } from '../../connections/setup.ts';
import { setupConflict } from './errors.ts';
import type { SetupOptions, SetupSource } from './source.ts';

type Account = Awaited<ReturnType<typeof loadAccount>>;
type LockEntry = z.infer<typeof evalLockEntrySchema>;
type Operation = z.infer<typeof setupOperationSchema>;
type LockScope = { origin: string; organization_id: string };

/** What the failure path reports; each stage updates it before it can fail. */
export type SetupProgress = {
  stage: string;
  retained: boolean;
  deletedEvaluation: boolean;
  connectionChecks: Record<string, string>;
  activeInput: { path: string; index: number } | undefined;
  continuationOptions: string[];
};

export type SetupContext = {
  options: SetupOptions;
  source: SetupSource;
  files: Awaited<ReturnType<typeof openInputs>>;
  interactive: boolean;
  progress: SetupProgress;
};

type OperationContext = SetupContext & {
  account: Account;
  binding: ReturnType<typeof scopeFor>;
  lockScope: LockScope;
  previous: LockEntry | undefined;
};

const findLockEntry = async (source: SetupSource, lockScope: LockScope) => {
  const lockState = await optionalLocalJson(source.lock, evalLockSchema);
  return lockState?.entries.find(
    (entry) =>
      entry.origin === lockScope.origin &&
      entry.organization_id === lockScope.organization_id &&
      entry.config === source.configName,
  );
};

const resumeMatches = (context: OperationContext, operation: Operation) => {
  const { options, source, files, lockScope } = context;
  return !(
    jsonHash(lockScope) !==
      jsonHash({ origin: operation.origin, organization_id: operation.organization_id }) ||
    operation.config_path !== source.path ||
    (options.evaluation &&
      operation.evaluation_id &&
      options.evaluation !== operation.evaluation_id) ||
    operation.config.name !== source.definition.name ||
    jsonHash(source.config) !== jsonHash(operation.authored_config) ||
    jsonHash(operation.files) !== jsonHash(files.map((item) => item.descriptor))
  );
};

const assertResumable = (context: OperationContext, operation: Operation) => {
  const { pending } = context.source;
  if (!context.options.resume) {
    throw new CliError({
      code: 'SETUP_RESUME_REQUIRED',
      message: 'An unfinished setup request is retained.',
      hint: `Repeat setup with --resume and the same inputs. Receipt: ${pending}`,
    });
  }
  if (!resumeMatches(context, operation)) {
    throw new CliError({
      code: 'SETUP_SCOPE_INVALID',
      message: 'Resume requires the original account, configuration and input bytes.',
      hint: `Use the original API origin, profile, organization and config path, and restore the original eval.json and inputs. If an earlier Malm CLI started this setup with a form the current schema rejects, finish it with that CLI version, then run setup again. Receipt: ${pending}`,
    });
  }
};

const assertNewSetupAllowed = (options: SetupOptions, previous: LockEntry | undefined) => {
  if (options.resume) {
    throw apiClientError(
      'SETUP_RECEIPT_MISSING',
      'There is no unfinished setup receipt to resume.',
    );
  }
  if (previous && options.evaluation && options.evaluation !== previous.evaluation_id) {
    throw apiClientError(
      'SETUP_SCOPE_INVALID',
      'This configuration is already bound to a different evaluation.',
    );
  }
};

// A locked evaluation the server no longer returns is a stale lock, not a bare 404.
const readCurrentDefinition = async (context: OperationContext, id: string | undefined) =>
  id
    ? await readDefinition(context.account, id).catch((error: unknown) => {
        if (context.previous && error instanceof ApiHttpError && error.status === 404) {
          return null;
        }
        throw error;
      })
    : null;

type StoredDefinition = Awaited<ReturnType<typeof readCurrentDefinition>>;

// Resolve the stored definition before any connection prompt so a conflict
// fails without asking the user to rebind connections.
const assertLockCurrent = (context: OperationContext, current: StoredDefinition) => {
  const { previous, account, progress } = context;
  if (
    !previous ||
    (current &&
      current.revision === previous.revision &&
      jsonHash(current.config) === previous.config_sha256)
  ) {
    return;
  }
  progress.deletedEvaluation = current === null;
  throw setupConflict(
    current
      ? 'The cloud revision or stored definition differs from this local lock entry. Read the newer cloud definition before updating.'
      : 'The locked evaluation no longer exists on the server.',
    {
      evaluationId: previous.evaluation_id,
      evaluationDeleted: progress.deletedEvaluation,
      ...(current ? { nextArgv: readDefinitionArgv(account, previous.evaluation_id) } : {}),
    },
  );
};

const buildOperation = (
  context: OperationContext,
  request: { pinned: EvalConfigDraft; id: string | undefined; current: StoredDefinition },
) => {
  const { pinned, id, current } = request;
  const operation = setupOperationSchema.parse({
    schema_version: 1,
    ...context.lockScope,
    profile: context.binding.profile,
    config_path: context.source.path,
    config: pinned,
    authored_config: context.source.config,
    files: context.files.map((item) => item.descriptor),
    stage: 'definition',
    evaluation_id: id ?? null,
    expected_revision: current?.revision ?? null,
    upload_id: null,
  });
  if (current && definitionMatches(operation, current)) {
    operation.stage = 'inputs';
  }
  return operation;
};

const startOperation = async (context: OperationContext, pinned: EvalConfigDraft) => {
  const { options, source, previous, account, progress } = context;
  assertNewSetupAllowed(options, previous);
  const id = options.evaluation ?? previous?.evaluation_id;
  const current = await readCurrentDefinition(context, id);
  assertLockCurrent(context, current);
  progress.connectionChecks = await attachSetupConnections(pinned, account, {
    human: context.interactive && process.stdin.isTTY && process.stdout.isTTY,
    refresh: options.refreshConnections,
  });
  const operation = buildOperation(context, { pinned, id, current });
  await writeLocalJson(source.pending, toJsonValue(operation), true);
  progress.retained = true;
  return operation;
};

/** Resumes the retained operation or records a new one, returning it with the config it sends. */
export const prepareOperation = async (context: SetupContext, account: Account) => {
  const { source, progress } = context;
  const binding = scopeFor(account),
    lockScope = { origin: binding.origin, organization_id: binding.organization_id };
  progress.continuationOptions = accountArguments(account);
  progress.stage = 'read_lock';
  await prepareLockDirectory(source.directory);
  const previous = await findLockEntry(source, lockScope);
  const operationContext = { ...context, account, binding, lockScope, previous };
  const retainedOperation = await optionalLocalJson(source.pending, setupOperationSchema);
  progress.retained = retainedOperation !== null;
  // Work on a deep copy so `config` stays the authored shape for verification and resume.
  const pinned = applyConnectionPins(
    structuredClone(source.config),
    previous ?? { connections: {}, observations: {} },
  );
  if (retainedOperation) {
    assertResumable(operationContext, retainedOperation);
    return {
      operation: retainedOperation,
      pinned: retainedOperation.config,
      binding,
      lockScope,
      previous,
    };
  }
  const operation = await startOperation(operationContext, pinned);
  return { operation, pinned, binding, lockScope, previous };
};
