import { CliError } from './errors.ts';
import type { Command } from 'commander';

import {
  claudePlanProfile,
  connectClaudeCommand,
  disconnectClaudeCommand,
  statusClaudeCommand,
} from './claude-plan/commands.ts';
import { registerAiProviderCommands } from './ai-providers/commands.ts';
import { outputMode, type OutputMode } from './presentation.ts';
import { registerFormatCommand } from './format/commands.ts';
import { registerServerCommands } from './server/commands.ts';
import { registerUpdateCommand } from './update/commands.ts';
import { registerWebGradeCommands } from './web-assess/commands.ts';

const planAgent = (value: string): void => {
  if (value !== 'claude') {
    throw new CliError({
      code: 'INVALID_ARGUMENTS',
      message: 'Choose the claude plan.',
      hint: 'Run malm plan --help.',
      exitCode: 2,
    });
  }
};

const registerPlanCommands = (program: Command, mode: () => OutputMode): void => {
  const plan = program
    .command('plan')
    .description(
      'Manage a Claude plan connection on this machine; separate from Malm account sign-in',
    );
  const profile = () => claudePlanProfile(program.opts()['profile']);
  plan
    .command('connect <agent>')
    .description('Save a Claude container token for evaluations against a local Malm server')
    .requiredOption(
      '--container-token',
      'Run claude setup-token and save its pasted token, or save CLAUDE_CODE_OAUTH_TOKEN, for evaluations against a local Malm server',
    )
    .action(async (rawAgent: string) => {
      planAgent(rawAgent);
      await connectClaudeCommand(profile(), mode);
    });
  plan
    .command('status <agent>')
    .description('Report a local plan state without printing credential values')
    .action(async (rawAgent: string) => {
      planAgent(rawAgent);
      await statusClaudeCommand(profile(), mode);
    });
  plan
    .command('disconnect <agent>')
    .description('Log out of a plan and delete its Malm-owned agent directory')
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (rawAgent: string, raw: { yes?: boolean }) => {
      planAgent(rawAgent);
      await disconnectClaudeCommand(profile(), raw.yes === true, mode);
    });
};

export const registerCommands = (program: Command, packageRoot: string): void => {
  const mode = () => outputMode(Boolean(program.opts()['json']));

  registerPlanCommands(program, mode);
  registerFormatCommand(program, mode);
  registerUpdateCommand(program, mode, packageRoot);
  registerWebGradeCommands(program, mode);
  registerServerCommands(program, mode, packageRoot);
  registerAiProviderCommands(program, mode, packageRoot);
};
