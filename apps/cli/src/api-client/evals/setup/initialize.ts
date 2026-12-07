import { open, realpath } from 'node:fs/promises';
import { pathExists } from '../../../files.ts';
import { constants } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { CliError } from '../../../errors.ts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';
import { evaluationStarter, evaluationStarterJson } from './starter.ts';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { accountGuidance, accountOptionArguments } from '../../account.ts';
import { repairSkills } from '../../management/lifecycle.ts';
import { errorCode } from '@malm/os-compat';
import { optionalLocalJson } from '../../files/local.ts';
import { evalLockPath, evalPendingPath } from './lock.ts';
import { evalLockSchema, setupOperationSchema } from './setup.schema.ts';

const starterAgent = evaluationStarter.agents[0];

export const initializeEvaluation = async (
  packageRoot: string,
  selected = 'eval.json',
  account: z.input<typeof accountOptionsSchema> = {},
) => {
  const access = await accountGuidance(account);
  const setup = {
    argv: [
      'malm',
      ...(await accountOptionArguments(account)),
      'eval',
      'setup',
      '--config',
      resolve(selected),
    ],
    cwd: process.cwd(),
  };
  if ((await realpath(process.cwd())) === (await realpath(homedir()))) {
    throw new CliError({
      code: 'SKILL_PROJECT_REQUIRED',
      message: 'Initialize an evaluation in a project directory, rather than your home directory.',
      hint: 'Choose or create a project directory, then repeat setup --init.',
    });
  }
  const destination = resolve(selected);
  const directory = await realpath(dirname(destination)).catch(() => {
    throw new CliError({
      code: 'SETUP_DIRECTORY_UNAVAILABLE',
      message: 'The configuration directory does not exist or cannot be read.',
      hint: 'Create the project directory or select an existing directory with --config.',
      details: { config_path: destination },
    });
  });
  const path = join(directory, basename(destination));
  const configName = basename(path);
  const pendingPath = evalPendingPath(directory, configName);
  const lockPath = evalLockPath(directory);
  // A lock entry or unfinished operation for THIS configuration forbids a replacement
  // draft. Sibling configurations in the same directory are independent.
  let retained = false;
  if (await pathExists(pendingPath)) {
    const pending = await optionalLocalJson(pendingPath, setupOperationSchema).catch(() => null);
    retained = pending === null || pending.config_path === path;
  }
  if (!retained && (await pathExists(lockPath))) {
    const lock = await optionalLocalJson(lockPath, evalLockSchema).catch(() => null);
    retained = lock === null || lock.entries.some((entry) => entry.config === configName);
  }
  if (retained) {
    throw new CliError({
      code: 'DRAFT_RECEIPT_EXISTS',
      message: 'This configuration already has a setup lock entry or an unfinished setup.',
      hint: 'Preserve the lock entry and recover the original configuration, or choose a different --config path for a new draft.',
      details: { config_path: path },
    });
  }
  evaluationSetupConfigSchema.parse(evaluationStarter);
  try {
    const file = await open(
      path,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.writeFile(evaluationStarterJson);
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    if (errorCode(error) === 'EEXIST') {
      throw new CliError({
        code: 'DRAFT_EXISTS',
        message: 'The selected configuration already exists; it was not overwritten.',
        hint: 'Review that file and run setup without --init, or select a new --config path.',
        details: { config_path: path },
      });
    }
    throw error;
  }
  let lifecycle: Awaited<ReturnType<typeof repairSkills>>;
  try {
    lifecycle = await repairSkills(process.cwd(), packageRoot);
  } catch (error) {
    if (!(error instanceof CliError)) {
      throw error;
    }
    throw new CliError(
      {
        code: error.code,
        message: error.message,
        hint: `The draft was created at ${path}. Resolve the Skill installation issue, then run setup without --init. ${error.hint}`,
        details: {
          ...error.details,
          config_path: path,
          draft_created: true,
          next_action: setup,
        },
      },
      'external',
    );
  }
  return {
    status: 'draft_created',
    config_path: path,
    skills: lifecycle.skills,
    server_access: 'not_checked',
    uploaded: false,
    execution_submitted: false,
    review: [
      'Replace the placeholder company, MCP server and tool names with your own supported target, then review the task and requirements.',
      `The starter runs Claude Code with ${starterAgent.model}; the server needs ${starterAgent.auth.key_env} set. The MCP URL and tool name are placeholders to replace.`,
      'Initialization makes no model calls. Executing the evaluation may incur provider charges.',
    ],
    account_setup: access,
    // With no server chosen, whoami would only fail ORIGIN_REQUIRED; account_setup says how to start one.
    next_action: access.verification_action.argv.includes('--api-origin')
      ? access.verification_action
      : null,
    setup_action: { ...setup, argv: [...setup.argv.slice(0, -1), path] },
  };
};
