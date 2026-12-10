import type { Command } from 'commander';

import { registerAiProviderCommands } from './ai-providers/commands.ts';
import { outputMode } from './presentation.ts';
import { registerFormatCommand } from './format/commands.ts';
import { registerServerCommands } from './server/commands.ts';
import { registerSkillsCommands } from './skills/commands.ts';
import { registerUpdateCommand } from './update/commands.ts';
import { registerWebGradeCommands } from './web-assess/commands.ts';

export const registerCommands = (program: Command, packageRoot: string): void => {
  const mode = () => outputMode(Boolean(program.opts()['json']));

  registerFormatCommand(program, mode);
  registerUpdateCommand(program, mode, packageRoot);
  registerSkillsCommands(program, mode, packageRoot);
  registerWebGradeCommands(program, mode);
  registerServerCommands(program, mode, packageRoot);
  registerAiProviderCommands(program, mode, packageRoot);
};
