import { opencodeVersion } from '@malm/eval-contracts';
export { opencodeVersion } from '@malm/eval-contracts';
export const opencodeInstallation = {
  id: `opencode@${opencodeVersion}`,
  dockerfile: `RUN npm install --global --libc=glibc --no-audit --no-fund opencode-ai@${opencodeVersion} && rm -rf /root/.npm && opencode --version | grep -Fq ${opencodeVersion}`,
};
