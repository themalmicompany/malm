import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isJsonObject, parseJson, type JsonValue } from '@malm/contracts';
import type { z } from 'zod';

import { CliError, cliErrors, type ErrorDetails } from '../errors.ts';
import { isWindows, npmCommand } from '@malm/os-compat';
import { join } from 'node:path';
import { packageIdentity } from './skill-lifecycle.ts';
import { findWorkspaceRoot } from '../workspace/workspace.ts';
import { statusEnvelopeSchema, updatedCliErrorSchema } from './skill-update.schema.ts';
import type { updateResultSchema } from './skill-update.schema.ts';
import type { LifecycleResult } from './skill-lifecycle.ts';

const execute = promisify(execFile);

export type UpdateResult = z.infer<typeof updateResultSchema>;

const parseStatusEnvelope = (output: string): LifecycleResult => {
  let value: JsonValue;
  try {
    value = parseJson(output.trim());
  } catch {
    throw cliErrors.updateFailed('updated_cli');
  }
  const result = statusEnvelopeSchema.safeParse(value);
  if (!result.success) {
    throw cliErrors.updateFailed('updated_cli');
  }
  return { ready: result.data.data.skills_ready, skills: result.data.data.skills };
};

const parseUpdatedCliError = (
  error: Error | JsonValue,
  previousVersion: string,
  version: string,
): CliError => {
  const processError = error instanceof Error ? error : isJsonObject(error) ? error : undefined;
  if (processError === undefined) {
    return cliErrors.updateFailed('updated_cli');
  }
  const output =
    'stdout' in processError && typeof processError['stdout'] === 'string'
      ? processError['stdout']
      : 'stderr' in processError && typeof processError['stderr'] === 'string'
        ? processError['stderr']
        : undefined;
  if (output === undefined) {
    return cliErrors.updateFailed('updated_cli');
  }
  try {
    const result = updatedCliErrorSchema.safeParse(parseJson(output.trim()));
    if (!result.success) {
      throw new Error();
    }
    const value = result.data.error;
    const sourceDetails = value.details ?? {};
    const details: ErrorDetails = {
      ...sourceDetails,
      cli_version: version,
      skill_version: previousVersion,
    };
    return new CliError(
      {
        code: value['code'],
        message: value['message'],
        hint:
          typeof value['hint'] === 'string'
            ? value['hint']
            : 'The package was updated. Run malm eval setup to repair the Skill installation.',
        details,
      },
      'external',
    );
  } catch {
    return cliErrors.updateFailed('updated_cli');
  }
};

const runUpdatedCli = async (packageRoot: string, args: string[]): Promise<string> => {
  const invocation: [string, string[]] = isWindows
    ? [process.execPath, [join(packageRoot, 'dist/index.js'), ...args]]
    : ['malm', args];
  const result = await execute(...invocation, {
    encoding: 'utf8',
  });
  return result.stdout;
};

export const updateCli = async (input: {
  packageRoot: string;
  projectDir?: string;
}): Promise<UpdateResult> => {
  const previous = await packageIdentity(input.packageRoot);
  const projectDir = await findWorkspaceRoot(input.projectDir);
  if (projectDir === undefined) {
    throw cliErrors.invalidArguments('Run update from an Malm workspace or pass --project-dir');
  }
  try {
    await execute(...npmCommand(['install', '--global', `${previous.name}@latest`]), {
      encoding: 'utf8',
      cwd: projectDir,
    });
  } catch {
    throw cliErrors.updateFailed('package_update');
  }

  let version: string;
  try {
    version = (await runUpdatedCli(input.packageRoot, ['--version'])).trim();
    if (!version) {
      throw new Error();
    }
  } catch {
    throw cliErrors.updateFailed('updated_cli');
  }

  try {
    const lifecycle = parseStatusEnvelope(
      await runUpdatedCli(input.packageRoot, ['--json', 'status', '--project-dir', projectDir]),
    );
    if (!lifecycle.ready) {
      throw cliErrors.updateFailed('updated_cli');
    }
    return {
      previous_version: previous.version,
      version,
      ...lifecycle,
    };
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw parseUpdatedCliError(
      error instanceof Error ? error : String(error),
      previous.version,
      version,
    );
  }
};
