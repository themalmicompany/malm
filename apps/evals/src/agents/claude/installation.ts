import { claudeVersion } from '@malm/eval-contracts';
export { claudeVersion } from '@malm/eval-contracts';
export const claudeInstallation = {
  id: `claude@${claudeVersion}`,
  dockerfile: `RUN npm install --global --libc=glibc --no-audit --no-fund @anthropic-ai/claude-code@${claudeVersion} && rm -rf /root/.npm && claude --version | grep -Fq ${claudeVersion}`,
};
