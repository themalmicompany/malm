import { claudeVersion } from '@malm/eval-contracts';
import { cliInstallation } from '../shared/cli-installation.ts';
export { claudeVersion } from '@malm/eval-contracts';
export const claudeInstallation = cliInstallation({
  kind: 'claude',
  version: claudeVersion,
  install: `--libc=glibc --no-audit --no-fund @anthropic-ai/claude-code@${claudeVersion}`,
});
