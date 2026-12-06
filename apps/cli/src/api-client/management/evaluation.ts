import { dirname, resolve, basename } from 'node:path';
import type { z } from 'zod';
import { CliError } from '../../errors.ts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';
import { optionalLocalJson, readLocalJson } from '../files/local.ts';
import { jsonHash } from '../evals/setup/definition.ts';
import { setupOperationSchema, evalLockSchema } from '../evals/setup/setup.schema.ts';
import { evalLockPath, evalPendingPath, applyConnectionPins } from '../evals/setup/lock.ts';
import { accountOptionsSchema } from '../account.schema.ts';
import { accountGuidance, accountOptionArguments } from '../account.ts';
import { chosenLocalServerOrigin, readyLocalServerOrigin } from '../origin.ts';

export const inspectEvaluation = async (
  directory: string,
  selected: string,
  account: z.input<typeof accountOptionsSchema> = {},
) => {
  const path = resolve(directory, selected);
  let config: z.infer<typeof evaluationSetupConfigSchema> | null = null;
  let validation: {
    code: string;
    message: string;
    hint: string;
    details: CliError['details'];
  } | null = null;
  try {
    config = await readLocalJson(path, evaluationSetupConfigSchema, 1024 ** 2);
  } catch (error) {
    if (!(error instanceof CliError)) {
      throw error;
    }
    validation = {
      code: error.code,
      message: error.message,
      hint: error.hint,
      details: error.details,
    };
  }
  const lockPath = evalLockPath(dirname(path));
  const pendingPath = evalPendingPath(dirname(path), basename(path));
  let lockState: z.infer<typeof evalLockSchema> | null = null;
  let pending: z.infer<typeof setupOperationSchema> | null = null;
  let lockError: string | null = null;
  try {
    pending = await optionalLocalJson(pendingPath, setupOperationSchema);
    lockState = await optionalLocalJson(lockPath, evalLockSchema);
  } catch (error) {
    if (!(error instanceof CliError)) {
      throw error;
    }
    lockError = error.code;
  }
  const entries = lockState?.entries ?? [];
  const configName = basename(path);
  const pendingOperation = pending?.config_path === path ? pending : null;
  const profile = account.profile ?? pendingOperation?.profile ?? 'default';
  const explicitOrigin = account.apiOrigin ?? process.env['MALM_API_ORIGIN'];
  const requestedOrg = account.org;
  const namedOrigins = pendingOperation
    ? [pendingOperation.origin]
    : [
        ...new Set(
          entries
            .filter(
              (candidate) =>
                candidate.config === configName &&
                (requestedOrg === undefined || candidate.organization_id === requestedOrg),
            )
            .map((c) => c.origin),
        ),
      ];
  // Retained origins win over the local server; with none or several, the local record decides
  // and must be usable (or absent), as in resolveApiOrigin. A single retained origin never reads it.
  const localOrigin =
    explicitOrigin === undefined && namedOrigins.length !== 1
      ? await chosenLocalServerOrigin()
      : await readyLocalServerOrigin();
  // Anything else is ambiguous: never fall back to the hosted API silently.
  let requestedOrigin = explicitOrigin;
  if (requestedOrigin === undefined) {
    if (namedOrigins.length === 1) {
      requestedOrigin = namedOrigins[0];
    } else if (namedOrigins.length === 0) {
      requestedOrigin = localOrigin;
    } else if (localOrigin !== undefined && namedOrigins.includes(localOrigin)) {
      requestedOrigin = localOrigin;
    } else {
      throw new CliError({
        code: 'SETUP_ORIGIN_AMBIGUOUS',
        message: `${configName} is retained for more than one API origin: ${namedOrigins.join(', ')}.`,
        hint: 'Pass --api-origin with the origin to inspect.',
        exitCode: 2,
      });
    }
  }
  // Match only this configuration: the basename must agree, and any origin or
  // organization the caller named must agree too. An ambiguous match selects nothing
  // rather than an arbitrary entry.
  const candidates = entries.filter(
    (candidate) =>
      candidate.config === configName &&
      (requestedOrigin === undefined || candidate.origin === requestedOrigin) &&
      (requestedOrg === undefined || candidate.organization_id === requestedOrg),
  );
  const entry = candidates.length === 1 ? candidates[0] : undefined;
  const retained = pendingOperation ?? entry;
  const retainedOrigin = retained?.origin;
  const retainedOrg = retained?.organization_id;
  const apiOrigin = requestedOrigin ?? retainedOrigin;
  const org = account.org ?? retainedOrg;
  const selectedScope = {
    apiOrigin,
    profile,
    org,
    allowLoopbackHttp:
      account.allowLoopbackHttp === true ||
      (localOrigin !== undefined && apiOrigin === localOrigin) ||
      retainedOrigin?.startsWith('http:') === true,
  };
  const parsedScope = accountOptionsSchema.safeParse(selectedScope);
  let args: string[] = [];
  let scopeError: string | null = null;
  if (!parsedScope.success) {
    scopeError = 'SETUP_SCOPE_INVALID';
  } else {
    try {
      args = await accountOptionArguments(parsedScope.data);
      if (
        pendingOperation &&
        (args[1] !== pendingOperation.origin ||
          parsedScope.data.org !== pendingOperation.organization_id)
      ) {
        scopeError = 'SETUP_SCOPE_INVALID';
      }
    } catch (error) {
      if (!(error instanceof CliError)) {
        throw error;
      }
      scopeError = error.code;
    }
  }
  const prefix = ['malm', ...args];
  const matches = Boolean(
    config &&
    entry &&
    jsonHash({ ...applyConnectionPins(config, entry), evaluation_id: entry.evaluation_id }) ===
      entry.config_sha256,
  );
  const pendingMatches = Boolean(
    config && pendingOperation && jsonHash(config) === jsonHash(pendingOperation.authored_config),
  );
  const blocked = Boolean(
    lockError || scopeError || (retained && !config) || (pendingOperation && !pendingMatches),
  );
  let argv: string[] | null = null;
  let next: string;
  if (lockError) {
    next = 'Preserve the unreadable setup lock entry and resolve it before synchronization.';
  } else if (scopeError) {
    next = pendingOperation
      ? `The selected account differs from the retained setup. Use the original origin and organization recorded in ${pendingPath} before recovery.`
      : 'Select a valid API origin, profile and organization before continuing.';
  } else if (retained && !config) {
    next =
      'Restore the original configuration for the retained setup; do not initialize a replacement draft.';
  } else if (pendingOperation && !pendingMatches) {
    next =
      'Restore the original configuration before resuming the retained setup. Do not edit or delete its lock entry.';
  } else if (pendingOperation) {
    if (pendingOperation.evaluation_id) {
      argv = [
        ...prefix,
        'eval',
        'setup',
        '--config',
        path,
        ...pendingOperation.files.flatMap((file) => ['--input', file.path]),
        '--resume',
        '--evaluation',
        pendingOperation.evaluation_id,
      ];
      next =
        'Resume the retained request with its original configuration and inputs. Resume verifies their hashes; status has not rechecked input bytes.';
    } else {
      argv = [...prefix, 'eval', 'list'];
      next =
        'Definition creation may already have succeeded. Locate it with eval list, then resume the original setup with --resume --evaluation <id> and the original inputs. Do not create a replacement.';
    }
  } else if (!config) {
    if (validation?.code === 'LOCAL_FILE_MISSING') {
      argv = [...prefix, 'eval', 'setup', '--init', '--config', path];
      next =
        'Create an offline starter, or ask your agent to author eval.json using malm-eval-setup.';
    } else {
      next = 'Repair the reported configuration fields before synchronization.';
    }
  } else {
    argv = [...prefix, 'whoami'];
    next =
      'Review the configuration and inputs, then verify account access with whoami before synchronization or preview. Status has not checked credentials, input bytes or the cloud revision.';
  }
  return {
    configuration: {
      status: config ? 'valid' : validation?.code === 'LOCAL_FILE_MISSING' ? 'missing' : 'invalid',
      path,
      error_code: validation?.code ?? null,
      validation,
    },
    last_synchronization: entry
      ? {
          evaluation_id: entry.evaluation_id,
          revision: entry.revision,
          matches_local_configuration: matches,
          server_revision: 'not_checked',
        }
      : null,
    pending_synchronization: pendingOperation
      ? {
          receipt_path: pendingPath,
          stage: pendingOperation.stage,
          evaluation_id: pendingOperation.evaluation_id,
          matches_local_configuration: pendingMatches,
          input_paths: pendingOperation.files.map((file) => file.path),
        }
      : null,
    receipt_error: lockError,
    scope_error: scopeError,
    next,
    next_action: argv ? { argv, cwd: directory } : null,
    setup_action:
      config && !pendingOperation && !blocked && !matches
        ? { argv: [...prefix, 'eval', 'setup', '--config', path], cwd: directory }
        : null,
    account_setup:
      parsedScope.success && !scopeError && !lockError
        ? await accountGuidance(parsedScope.data, directory)
        : null,
  };
};
