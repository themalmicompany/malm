import type { Command } from 'commander';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { printResult, startWorkflow, type OutputMode } from '../presentation.ts';
import { setupLifecycle } from './skill-lifecycle.ts';

export const registerSkillsCommands = (
  program: Command,
  mode: () => OutputMode,
  packageRoot: string,
): void => {
  program
    .command('skills')
    .description('Manage the Malm Skills for your agent')
    .command('install')
    .description('Install the Malm Skills in this directory, or for your whole account')
    .option('--global', 'Install for every project of this user account instead of this directory')
    .action(async (options: { global?: boolean }) => {
      const currentMode = mode();
      startWorkflow(currentMode, 'Install Malm Skills');
      const base = options.global ? homedir() : process.cwd();
      const result = await setupLifecycle(base, packageRoot, options.global ? 'global' : 'project');
      printResult(result, currentMode, {
        title: options.global ? 'Malm Skills installed for your account' : 'Malm Skills installed',
        fields: [
          ['Skill version', result.skills.package_version],
          ...result.skills.destinations.map(
            (destination) =>
              ['Location', resolve(base, destination.location.replace(/^~\//, ''))] as const,
          ),
        ],
        next: 'Restart your agent so it loads the Skills.',
      });
    });
};
