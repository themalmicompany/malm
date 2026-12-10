import { open, realpath } from 'node:fs/promises';
import { pathExists } from '../../../files.ts';
import { constants } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { CliError } from '../../../errors.ts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';
import { cliStarter, evaluationStarter } from './starter.ts';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { accountGuidance, accountOptionArguments } from '../../account.ts';
import { repairSkills } from '../../management/lifecycle.ts';
import { errorCode } from '@malm/os-compat';
import { optionalLocalJson } from '../../files/local.ts';
import { evalLockPath, evalPendingPath } from './lock.ts';
import { evalLockSchema, setupOperationSchema } from './setup.schema.ts';

const starterAgent = evaluationStarter.agents[0];

type StarterOptions = {
  interface?: 'cli' | 'mcp-http' | undefined;
  source?: string | undefined;
  command?: string | undefined;
  url?: string | undefined;
};

const invalidStarter = (message: string, hint: string) =>
  new CliError({ code: 'SETUP_OPTIONS_INVALID', message, hint });

const cliStarterFor = ({ source, command, url }: StarterOptions) => {
  const match = /^npm:(.+)@([^@]+)$/u.exec(source ?? '');
  if (!match || url) {
    throw invalidStarter(
      '--interface cli needs --source npm:<package>@<exact-version> and takes no --url.',
      'Repeat with, for example, --interface cli --source npm:semver@7.8.6.',
    );
  }
  return cliStarter({ package: match[1] ?? '', version: match[2] ?? '' }, command);
};

/** The starter for the chosen interface; no options keeps the MCP placeholder. */
const chooseStarter = (options: StarterOptions) => {
  const { interface: kind = 'mcp-http', source, command, url } = options;
  if (kind === 'cli') {
    return cliStarterFor(options);
  }
  if (source || command) {
    throw invalidStarter(
      '--source and --command need --interface cli; --interface mcp-http takes only --url.',
      'Use --interface cli --source npm:<package>@<version>, or --interface mcp-http --url https://<server>/mcp.',
    );
  }
  return url
    ? { ...evaluationStarter, interface: { ...evaluationStarter.interface, url } }
    : evaluationStarter;
};

const assertProjectDirectory = async () => {
  if ((await realpath(process.cwd())) === (await realpath(homedir()))) {
    throw new CliError({
      code: 'SKILL_PROJECT_REQUIRED',
      message: 'Initialize an evaluation in a project directory, rather than your home directory.',
      hint: 'Choose or create a project directory, then repeat setup --init.',
    });
  }
};

const draftLocation = async (selected: string) => {
  const destination = resolve(selected);
  const directory = await realpath(dirname(destination)).catch(() => {
    throw new CliError({
      code: 'SETUP_DIRECTORY_UNAVAILABLE',
      message: 'The configuration directory does not exist or cannot be read.',
      hint: 'Create the project directory or select an existing directory with --config.',
      details: { config_path: destination },
    });
  });
  return { directory, path: join(directory, basename(destination)) };
};

// A lock entry or unfinished operation for THIS configuration forbids a replacement
// draft. Sibling configurations in the same directory are independent.
const setupRetained = async (directory: string, path: string) => {
  const configName = basename(path);
  const pendingPath = evalPendingPath(directory, configName);
  const lockPath = evalLockPath(directory);
  if (await pathExists(pendingPath)) {
    const pending = await optionalLocalJson(pendingPath, setupOperationSchema).catch(() => null);
    if (pending === null || pending.config_path === path) {
      return true;
    }
  }
  if (!(await pathExists(lockPath))) {
    return false;
  }
  const lock = await optionalLocalJson(lockPath, evalLockSchema).catch(() => null);
  return lock === null || lock.entries.some((entry) => entry.config === configName);
};

const writeDraft = async (path: string, starter: unknown) => {
  try {
    const file = await open(
      path,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.writeFile(`${JSON.stringify(starter, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error;
    }
    throw new CliError({
      code: 'DRAFT_EXISTS',
      message: 'The selected configuration already exists; it was not overwritten.',
      hint: 'Review that file and run setup without --init, or select a new --config path.',
      details: { config_path: path },
    });
  }
};

const installSkills = async (
  packageRoot: string,
  path: string,
  setup: { argv: string[]; cwd: string },
) => {
  try {
    return await repairSkills(process.cwd(), packageRoot);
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
};

const reviewNotes = (starter: ReturnType<typeof chooseStarter>) => {
  const isCli = starter.interface.kind === 'cli';
  let placeholders = '';
  if (starter.interface.kind === 'mcp-http') {
    placeholders =
      starter.interface.url === evaluationStarter.interface.url
        ? ' The MCP URL and tool name are placeholders to replace.'
        : ' The MCP tool name is a placeholder to replace.';
  }
  return [
    isCli
      ? 'Replace the placeholder company and product, then write the task and requirements for your CLI.'
      : 'Replace the placeholder company, MCP server and tool names with your own supported target, then review the task and requirements.',
    `The starter runs Claude Code with ${starterAgent.model}; the server needs ${starterAgent.auth.key_env} set.${placeholders}`,
    'Initialization makes no model calls. Executing the evaluation may incur provider charges.',
  ];
};

export const initializeEvaluation = async (
  packageRoot: string,
  selected = 'eval.json',
  options: z.input<typeof accountOptionsSchema> & StarterOptions = {},
) => {
  const starter = chooseStarter(options);
  const checked = evaluationSetupConfigSchema.safeParse(starter);
  if (!checked.success) {
    throw invalidStarter(
      `The starter is not a valid evaluation: ${checked.error.issues.map((issue) => issue.message).join('; ')}`,
      'Correct --source, --command or --url and repeat setup --init.',
    );
  }
  const account = options;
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
  await assertProjectDirectory();
  const { directory, path } = await draftLocation(selected);
  if (await setupRetained(directory, path)) {
    throw new CliError({
      code: 'DRAFT_RECEIPT_EXISTS',
      message: 'This configuration already has a setup lock entry or an unfinished setup.',
      hint: 'Preserve the lock entry and recover the original configuration, or choose a different --config path for a new draft.',
      details: { config_path: path },
    });
  }
  await writeDraft(path, starter);
  const lifecycle = await installSkills(packageRoot, path, setup);
  return {
    status: 'draft_created',
    config_path: path,
    skills: lifecycle.skills,
    server_access: 'not_checked',
    uploaded: false,
    execution_submitted: false,
    review: reviewNotes(starter),
    account_setup: access,
    // With no server chosen, whoami would only fail ORIGIN_REQUIRED; account_setup says how to start one.
    next_action: access.verification_action.argv.includes('--api-origin')
      ? access.verification_action
      : null,
    setup_action: { ...setup, argv: [...setup.argv.slice(0, -1), path] },
  };
};
