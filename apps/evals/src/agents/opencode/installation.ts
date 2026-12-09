import { opencodeVersion } from '@malm/eval-contracts';
export { opencodeVersion } from '@malm/eval-contracts';
export const opencodeInstallation = {
  id: `opencode@${opencodeVersion}`,
  dockerfile: `RUN npm install --global --libc=glibc --no-audit --no-fund opencode-ai@${opencodeVersion} && rm -rf /root/.npm && (cd "$(npm root -g)/opencode-ai" && for package in node_modules/opencode-linux-*; do [ "$package/bin/opencode" -ef bin/opencode.exe ] || rm -rf "$package"; done) && opencode --version | grep -Fq ${opencodeVersion}`,
};
