import { opencodeVersion } from '@malm/eval-contracts';
import { cliInstallation } from '../shared/cli-installation.ts';
export { opencodeVersion } from '@malm/eval-contracts';
export const opencodeInstallation = cliInstallation({
  kind: 'opencode',
  version: opencodeVersion,
  install: `--libc=glibc --no-audit --no-fund opencode-ai@${opencodeVersion}`,
  // On amd64 npm installs two platform packages; keep only the one the postinstall linked.
  after:
    'cd lib/node_modules/opencode-ai && for package in node_modules/opencode-linux-*; do [ "$package/bin/opencode" -ef bin/opencode.exe ] || rm -rf "$package"; done',
});
