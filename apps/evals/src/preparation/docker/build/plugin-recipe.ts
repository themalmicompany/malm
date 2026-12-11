import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { pluginSourceKinds } from '@malm/eval-contracts';
import type { PluginFormat, preparationBuilderRequestSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { npmIsolationFlags } from './npm-isolation.ts';
import { pluginTreeProof } from './package-command.ts';
import type { Recipe } from './recipe.ts';

type Source = NonNullable<z.infer<typeof preparationBuilderRequestSchema>['source']>;
type FileSource = Extract<Source, { kind: 'git-repository' | 'marketplace' | 'local' }>;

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

/** Installs the plugin files already at `PLUGIN_ROOT`: its npm dependencies, then a Codex marketplace. */
const pluginInstallScript = (format: PluginFormat | undefined) => {
  // Claude and OpenCode never read a Codex marketplace, so their packages are not parsed for one.
  const codexLoads = format === undefined || format === 'codex' || format === 'agent-plugins';
  return `cd ${PLUGIN_ROOT} && if [ -f package.json ]; then if [ -f package-lock.json ]; then npm ci --foreground-scripts --no-audit --no-fund "$@"; else npm install --foreground-scripts --no-audit --no-fund "$@"; fi && npm link --ignore-scripts --no-audit --no-fund "$@"; fi && chown -R malm:malm ${PLUGIN_ROOT}${codexLoads ? ` && node -e 'eval(Buffer.from("${Buffer.from(marketplaceScript(format)).toString('base64')}", "base64").toString())'` : ''}`;
};

/**
 * Fetch a pinned npm plugin package and install it at `PLUGIN_ROOT`. Claude Code
 * loads it from that directory and OpenCode from its file path; Codex reads a
 * local marketplace, which is written here from the manifest it would install. The proof reads
 * the installed tree as data; the tarball digest is the file probe.
 */
export const npmPluginRecipe = (
  source: Extract<Source, { kind: 'npm' }>,
  format?: PluginFormat,
): Recipe => {
  const flags = npmIsolationFlags(source.package);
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
        `mkdir -p ${PLUGIN_ROOT} && tar -xzf /pack/candidate.tgz -C ${PLUGIN_ROOT} --strip-components=1 && ${pluginInstallScript(format)}`,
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

/** The staged plugin folder in the builder context, already snapshotted and hashed. */
export const PLUGIN_FOLDER = 'plugin-folder';

/** The pinned commit BuildKit fetches as the `malm-git` context, if the source has one. */
const gitContext = (source: FileSource) =>
  source.kind === 'marketplace'
    ? source.marketplace
    : source.kind === 'git-repository'
      ? source
      : undefined;

/** The `selected-project` stage: `/selected` holds the plugin files and `/project-sha256` their digest. */
const selectionStage = (source: FileSource) => {
  if (source.kind === 'local') {
    return [
      'FROM malm-base AS selected-project',
      `COPY ${PLUGIN_FOLDER}/files/ /selected/`,
      `COPY ${PLUGIN_FOLDER}/sha256 /project-sha256`,
    ];
  }
  const snapshot =
    source.kind === 'marketplace'
      ? ['marketplace', source.marketplace.revision, source.plugin, source.version]
      : ['directory', source.revision, source.directory ?? '', ...(source.include ?? [])];
  return [
    'FROM malm-base AS selected-project',
    'USER root',
    'COPY snapshot-public-git.mjs /snapshot-public-git.mjs',
    `RUN --network=none --mount=from=malm-git,target=/source ${JSON.stringify(['node', '/snapshot-public-git.mjs', ...snapshot])}`,
  ];
};

/**
 * Install a plugin from a pinned public Git commit, a Claude Code marketplace at a
 * pinned commit, or an uploaded folder. Git sources are fetched by BuildKit and
 * snapshotted offline; the folder was snapshotted by the builder. The snapshot digest
 * is the file probe and the proof reads the installed tree as data.
 */
export const filePluginRecipe = async (
  source: FileSource,
  format: PluginFormat | undefined,
  context: string,
): Promise<Recipe> => {
  const git = gitContext(source);
  if (git) {
    await cp(
      evaluationRuntimeFile('preparation/projects/snapshot-public-git.mjs'),
      join(context, 'snapshot-public-git.mjs'),
    );
  }
  return {
    sourceRecipe: [
      ...selectionStage(source),
      'FROM malm-base AS installed',
      'USER root',
      `RUN --mount=from=selected-project,src=/selected,target=/selected ${JSON.stringify([
        '/bin/sh',
        '-ec',
        `mkdir -p ${PLUGIN_ROOT} && cp -R /selected/. ${PLUGIN_ROOT}/ && ${pluginInstallScript(format)}`,
        'install-plugin',
        ...npmIsolationFlags(''),
      ])}`,
    ].join('\n'),
    ...(git ? { git: { url: git.url, revision: git.revision } } : {}),
    facts: ['COPY --from=selected-project /project-sha256 /opt/malm/project-sha256'],
    files: [{ path: '/opt/malm/project-sha256', kind: 'cat' }],
    proof: {
      script: pluginTreeProof,
      args: ['/c', `/c${PLUGIN_ROOT}`, '', '', '/malm-probes/file-0'],
    },
  };
};

const isFileSource = (source: Source): source is FileSource =>
  source.kind !== 'npm' && pluginSourceKinds.has(source.kind);

/** The recipe that installs a plugin from its source; other source kinds never load plugins. */
export const pluginRecipe = async (
  source: Source,
  format: PluginFormat | undefined,
  context: string,
): Promise<Recipe> => {
  if (source.kind === 'npm') {
    return npmPluginRecipe(source, format);
  }
  if (isFileSource(source)) {
    return filePluginRecipe(source, format, context);
  }
  throw new Error(`A plugin cannot be loaded from a ${source.kind} source.`);
};
