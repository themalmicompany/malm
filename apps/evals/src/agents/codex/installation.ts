import { codexVersion } from '@malm/eval-contracts';
export { codexVersion } from '@malm/eval-contracts';

export const codexInstallation = {
  id: `codex@${codexVersion}`,
  dockerfile: `RUN npm install --global --libc=glibc --ignore-scripts --no-audit --no-fund @openai/codex@${codexVersion} && rm -rf /root/.npm && codex --version | grep -q ${codexVersion}
RUN mkdir -p /tmp/codex-home && chown malm:malm /tmp/codex-home`,
};
