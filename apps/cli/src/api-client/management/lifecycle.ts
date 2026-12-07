import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { CliError } from '../../errors.ts';
import { inspectLifecycle } from '../../skills/skill-lifecycle.ts';
import { prepareWorkspace } from '../../workspace/workspace-layout.ts';
import { apiClientError } from '../client.ts';
import { shellArgument } from '../../presentation.ts';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../account.schema.ts';
import { accountOptionArguments } from '../account.ts';
import { inspectEvaluation } from './evaluation.ts';
import { toJsonValue } from '@malm/contracts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';
import { readLocalJson } from '../files/local.ts';

const projectRoot = async (selected: string, mutation: boolean) => {
  const root = await realpath(resolve(selected));
  if (mutation && root === (await realpath(homedir()))) {
    throw apiClientError(
      'SKILL_PROJECT_REQUIRED',
      'Run setup in a project directory, rather than your home directory.',
    );
  }
  for (const path of ['.agents', '.agents/skills', '.malm']) {
    const info = await lstat(join(root, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (info && (!info.isDirectory() || info.isSymbolicLink())) {
      throw apiClientError(
        'SKILL_PATH_INVALID',
        'Project metadata and Skill directories must be real directories without links.',
      );
    }
  }
  return root;
};
export const skillsInstalledNotice =
  'Skills were installed into this project. Use the Malm plugin or these copied Skills, not both; loading both gives the agent duplicate Skills.';
export const repairSkills = async (directory: string, packageRoot: string) => {
  const root = await projectRoot(directory, true);
  await prepareWorkspace(root, packageRoot);
  return inspectLifecycle(root, packageRoot);
};
export const inspectSkills = async (
  directory: string,
  packageRoot: string,
  config = 'eval.json',
  account: z.input<typeof accountOptionsSchema> = {},
) => {
  const root = await projectRoot(directory, false);
  const lifecycle = await inspectLifecycle(root, packageRoot);
  const evaluation = await inspectEvaluation(root, config, account);
  return {
    skills_ready: lifecycle.ready,
    skills: lifecycle.skills,
    project_dir: root,
    ...evaluation,
    api_access: 'not_checked',
    execution: 'not_checked',
    input_bytes: 'not_checked',
  };
};
export const setupAfterSkillRepair = async <T>(
  packageRoot: string,
  configuration: string,
  operation: () => Promise<T>,
  account: z.input<typeof accountOptionsSchema> = {},
) => {
  let lifecycle: Awaited<ReturnType<typeof repairSkills>> | undefined;
  const optionArguments = await accountOptionArguments(account);
  try {
    const configured = await lstat(configuration).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (!configured) {
      throw new CliError({
        code: 'EVAL_CONFIG_MISSING',
        message: 'The evaluation configuration does not exist.',
        hint: `Create a local starter with ${['malm', ...optionArguments, 'eval', 'setup', '--init', '--config', configuration].map(shellArgument).join(' ')}, or ask your agent to author this file using malm-eval-setup. No cloud request was made.`,
        details: {
          config_path: configuration,
          next_action: {
            argv: [
              'malm',
              ...optionArguments,
              'eval',
              'setup',
              '--init',
              '--config',
              configuration,
            ],
            cwd: process.cwd(),
          },
        },
      });
    }
    // Validate before repairSkills writes anything.
    await readLocalJson(configuration, evaluationSetupConfigSchema, 1024 ** 2);
    lifecycle = await repairSkills(process.cwd(), packageRoot);
    return { ...(await operation()), skills: lifecycle.skills };
  } catch (error) {
    if (!(error instanceof CliError)) {
      throw error;
    }
    throw new CliError(
      {
        code: error.code,
        message: error.message,
        hint: error.hint,
        retryable: error.retryable,
        exitCode: error.exitCode,
        details: {
          ...error.details,
          ...(lifecycle
            ? { skills_ready: lifecycle.ready, skills: toJsonValue(lifecycle.skills) }
            : {}),
        },
      },
      'external',
    );
  }
};
