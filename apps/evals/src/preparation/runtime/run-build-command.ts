import { executePreparationDocker } from '../docker/runner.ts';
import { runLocalBuildCommand } from './local-build-command.ts';

export const runBuildCommand = async (command: string, args: string[], logPath: string) => {
  if (command === 'docker') {
    await executePreparationDocker(args, { logPath });
  } else {
    await runLocalBuildCommand(command, args, logPath);
  }
};
