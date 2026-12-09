import { updateCli } from '../skills/skill-update.ts';
import type { Command } from 'commander';

import { printResult, startWorkflow, withProgress, type OutputMode } from '../presentation.ts';

export const registerUpdateCommand = (
  program: Command,
  mode: () => OutputMode,
  packageRoot: string,
): void => {
  program
    .command('update')
    .description('Update the npm-installed Malm CLI and managed Skills')
    .option('--project-dir <directory>', 'Project directory to update')
    .action(async (options: { projectDir?: string }) => {
      const currentMode = mode();
      startWorkflow(currentMode, 'Update CLI and Agent Skills');
      const result = await withProgress(currentMode, 'Updating the Malm CLI', () =>
        updateCli({
          packageRoot,
          ...(options.projectDir === undefined ? {} : { projectDir: options.projectDir }),
        }),
      );
      printResult(result, currentMode, {
        title: 'Malm update complete',
        next: 'Run malm status to check the project.',
        fields: [
          ['Previous version', result.previous_version],
          ['Version', result.version],
          ['Ready', String(result.ready)],
          ['Skills', result.skills.status],
          ['Skill version', result.skills.package_version],
        ],
        ...(result.ready ? {} : { next: 'Run malm eval setup to repair the Skill installation.' }),
      });
    });
};
