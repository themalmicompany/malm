import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { outputMode, printProgress } from '../presentation.ts';
import { hasManagedSkills } from './skill-lifecycle.ts';

export const missingSkillsHint =
  'This project has an eval.json but no Malm Skills. Run malm eval setup --config ./eval.json to add them.';

/** Once per command: tell a project with an eval.json but no Malm Skills how to add them. */
export const registerSkillsHint = (program: Command): void => {
  program.hook('preAction', (_program, action) => {
    const repairs = action.name() === 'setup' && action.parent?.name() === 'eval';
    const directory = process.cwd();
    if (!repairs && existsSync(join(directory, 'eval.json')) && !hasManagedSkills(directory)) {
      printProgress(outputMode(program.opts()['json'] === true), missingSkillsHint);
    }
  });
};
