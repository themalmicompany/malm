import { codexVersion } from '@malm/eval-contracts';
import { cliInstallation } from '../shared/cli-installation.ts';
export { codexVersion } from '@malm/eval-contracts';

export const codexInstallation = cliInstallation({
  kind: 'codex',
  version: codexVersion,
  install: `--libc=glibc --ignore-scripts --no-audit --no-fund @openai/codex@${codexVersion}`,
  setup: 'RUN mkdir -p /tmp/codex-home && chown malm:malm /tmp/codex-home',
});
