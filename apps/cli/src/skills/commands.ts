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
    .description(
      'Install the Malm Skills for your whole user account (malm eval setup --init adds them to one project)',
    )
    .requiredOption('--global', 'Install for every project of this user account')
    .action(async () => {
      const currentMode = mode();
      startWorkflow(currentMode, 'Install Malm Skills');
      const result = await setupLifecycle(homedir(), packageRoot, 'global');
      const destinations = result.skills.destinations.map((destination) => ({
        ...destination,
        location: resolve(homedir(), destination.location.replace(/^~\//, '')),
      }));
      printResult({ ...result, skills: { ...result.skills, destinations } }, currentMode, {
        title: 'Malm Skills installed for your account',
        fields: [
          ['Skill version', result.skills.package_version],
          ...destinations.map((destination) => ['Location', destination.location] as const),
        ],
        next: 'Restart your agent so it loads the Skills.',
      });
    });
};
