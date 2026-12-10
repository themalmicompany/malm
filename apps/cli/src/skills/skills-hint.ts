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
    // eval setup and skills install add the Skills, status reports them, and bare malm only prints help.
    const name =
      action.parent === program ? action.name() : `${action.parent?.name() ?? ''} ${action.name()}`;
    const quiet = action === program || ['status', 'eval setup', 'skills install'].includes(name);
    const directory = process.cwd();
    if (!quiet && existsSync(join(directory, 'eval.json')) && !hasManagedSkills(directory)) {
      printProgress(outputMode(program.opts()['json'] === true), missingSkillsHint);
    }
  });
};
