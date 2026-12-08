import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { outputMode, printProgress } from '../presentation.ts';
import { hasManagedSkills } from './skill-lifecycle.ts';

export const missingSkillsHint =
  'This project has an eval.json but no Malm Skills. malm eval setup --config ./eval.json adds them and syncs the evaluation.';

/** Once per command: tell a project with an eval.json but no Malm Skills how to add them. */
export const registerSkillsHint = (program: Command): void => {
  program.hook('preAction', (_program, action) => {
    // eval setup installs the Skills itself, status reports them, and bare malm only prints help.
    const quiet =
      action === program ||
      action.name() === 'status' ||
      (action.name() === 'setup' && action.parent?.name() === 'eval');
    const directory = process.cwd();
    if (!quiet && existsSync(join(directory, 'eval.json')) && !hasManagedSkills(directory)) {
      printProgress(outputMode(program.opts()['json'] === true), missingSkillsHint);
    }
  });
};
