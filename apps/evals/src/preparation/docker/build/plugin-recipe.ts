import type { PluginFormat, preparationBuilderRequestSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { npmIsolationFlags } from './npm-isolation.ts';
import { pluginTreeProof } from './package-command.ts';
import type { Recipe } from './recipe.ts';

type BuilderRequest = z.infer<typeof preparationBuilderRequestSchema>;

/** Registers a Codex or portable plugin by the manifest name inspection reads: root plugin.json wins unless Codex is requested. */
const marketplaceScript = (format: PluginFormat | undefined) => `const fs = require('fs');
for (const file of ${JSON.stringify(format === 'codex' ? ['.codex-plugin/plugin.json', 'plugin.json'] : ['plugin.json', '.codex-plugin/plugin.json'])}) {
  if (!fs.existsSync(file)) continue;
  const name = JSON.parse(fs.readFileSync(file, 'utf8')).name;
  const plugin = { name, source: { source: 'local', path: './plugin' }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' };
  fs.mkdirSync('/opt/malm/.agents/plugins', { recursive: true });
  fs.writeFileSync('/opt/malm/.agents/plugins/marketplace.json', JSON.stringify({ name: 'malm-evaluation', plugins: [plugin] }));
  break;
}`;

/** Where an installed plugin package lives in the candidate (the prepared candidate's `root`). */
export const PLUGIN_ROOT = '/opt/malm/plugin';

/**
 * Fetch a pinned npm plugin package and install it at `PLUGIN_ROOT`. Claude Code
 * loads it from that directory and OpenCode from its file path; Codex reads a
 * local marketplace, which is written here from the manifest it would install. The proof reads
 * the installed tree as data; the tarball digest is the file probe.
 */
export const npmPluginRecipe = (
  source: Extract<NonNullable<BuilderRequest['source']>, { kind: 'npm' }>,
  format?: PluginFormat,
): Recipe => {
  const flags = npmIsolationFlags(source.package);
  // Claude and OpenCode never read a Codex marketplace, so their packages are not parsed for one.
  const codexLoads = format === undefined || format === 'codex' || format === 'agent-plugins';
  return {
    sourceRecipe: [
      'FROM malm-base AS pack',
      'USER root',
      'WORKDIR /pack',
      `RUN ${JSON.stringify(['npm', 'pack', '--ignore-scripts', ...flags, `${source.package}@${source.version}`])}`,
      'RUN mv ./*.tgz ./candidate.tgz && sha256sum candidate.tgz > npm-sha256',
      'FROM malm-base AS installed',
      'USER root',
      `RUN --mount=from=pack,src=/pack,target=/pack ${JSON.stringify([
        '/bin/sh',
        '-ec',
        `mkdir -p ${PLUGIN_ROOT} && tar -xzf /pack/candidate.tgz -C ${PLUGIN_ROOT} --strip-components=1 && cd ${PLUGIN_ROOT} && if [ -f package-lock.json ]; then npm ci --foreground-scripts --no-audit --no-fund "$@"; else npm install --foreground-scripts --no-audit --no-fund "$@"; fi && npm link --ignore-scripts --no-audit --no-fund "$@" && chown -R malm:malm ${PLUGIN_ROOT}${codexLoads ? ` && node -e 'eval(Buffer.from("${Buffer.from(marketplaceScript(format)).toString('base64')}", "base64").toString())'` : ''}`,
        'install-plugin',
        ...flags,
      ])}`,
    ].join('\n'),
    facts: ['COPY --from=pack /pack/npm-sha256 /opt/malm/npm-sha256'],
    files: [{ path: '/opt/malm/npm-sha256', kind: 'cat' }],
    proof: {
      script: pluginTreeProof,
      args: ['/c', `/c${PLUGIN_ROOT}`, source.package, source.version, '/malm-probes/file-0'],
    },
  };
};
