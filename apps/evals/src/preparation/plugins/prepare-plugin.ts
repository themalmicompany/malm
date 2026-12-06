import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { extract } from 'tar';
import { parseJson } from '@malm/contracts';
import { type EvalConfig, type PreparedEvalCandidate } from '@malm/eval-contracts';
import { ensureRuntimeImage } from '../runtime/build-image.ts';
import { buildSourceImage } from '../runtime/build-source-image.ts';
import { snapshotProject } from '../projects/snapshot-project.ts';
import { inspectPlugin } from './inspect-plugin.ts';
import { requirePluginCompatibility } from '../../agents/configure-plugin.ts';
import { preserveShellPath } from '../runtime/preserve-shell-path.ts';
import { missingPluginFileSchema, pluginPackageSchema } from './inspect-plugin.schema.ts';

export const preparePlugin = async (input: {
  config: EvalConfig;
  preparationDirectory: string;
  evaluationDirectory?: string;
  projectDirectory?: string;
  commit?: string;
}): Promise<PreparedEvalCandidate> => {
  const { config, preparationDirectory: directory } = input;
  if (config.interface.kind !== 'plugin' || !config.source) {
    throw new Error('Expected a plugin source.');
  }
  const source = config.source;
  const project = join(directory, 'project');
  let checksum: string;
  if (source.kind === 'git-repository') {
    const root = input.projectDirectory ?? resolve(input.evaluationDirectory ?? '.');
    const snapshot = await snapshotProject(root, source.include, project);
    checksum = snapshot.sha256;
    await writeFile(join(directory, 'project-snapshot.json'), JSON.stringify(snapshot, null, 2), {
      mode: 0o600,
    });
  } else if (source.kind === 'npm') {
    const archive = join(directory, 'candidate.tgz');
    checksum = createHash('sha256')
      .update(await readFile(archive))
      .digest('hex');
    await mkdir(project, { mode: 0o700 });
    await extract({
      file: archive,
      cwd: project,
      strip: 1,
      strict: true,
      filter: (_path, entry) => {
        if (!('type' in entry) || !['File', 'Directory'].includes(entry.type)) {
          throw new Error(
            'Plugin archives must contain regular files and directories; links are not supported.',
          );
        }
        if (!_path.startsWith('package/') || _path.split('/').some((part) => part === '..')) {
          throw new Error('Plugin archive paths must remain inside package/.');
        }
        return true;
      },
    });
  } else {
    throw new Error('Unsupported plugin source.');
  }
  const plugin = await inspectPlugin(project, config.interface);
  const packageFile = await readFile(join(project, 'package.json'), 'utf8').catch((error) => {
    if (missingPluginFileSchema.safeParse(error).success) {
      return undefined;
    }
    throw error;
  });
  const pkg =
    packageFile === undefined ? undefined : pluginPackageSchema.parse(parseJson(packageFile));
  if (source.kind === 'npm' && (pkg?.name !== source.package || pkg.version !== source.version)) {
    throw new Error(
      'Downloaded plugin package does not match the requested name and exact version.',
    );
  }
  requirePluginCompatibility(config.agents, plugin.format);
  const base = await ensureRuntimeImage(config, directory);
  const marketplace = {
    name: 'malm-evaluation',
    plugins: [
      {
        name: plugin.identity.name,
        source: { source: 'local', path: './plugin' },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Productivity',
      },
    ],
  };
  const recipe = `FROM ${base.image}
USER root
COPY --chown=malm:malm project/ /opt/malm/plugin/
${pkg ? 'RUN cd /opt/malm/plugin && if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi && npm link --ignore-scripts --no-audit --no-fund\nENV PATH="/opt/malm/plugin/node_modules/.bin:$PATH"' : ''}
RUN mkdir -p /opt/malm/.agents/plugins && node -e 'require("fs").writeFileSync("/opt/malm/.agents/plugins/marketplace.json", Buffer.from("${Buffer.from(JSON.stringify(marketplace)).toString('base64')}", "base64"))'
USER malm
WORKDIR /workspace
`;
  let runtime = await buildSourceImage({ directory, base, recipe });
  for (const command of config.interface.commands ?? ['node']) {
    runtime = await preserveShellPath(runtime, directory, command);
  }
  return {
    kind: 'plugin',
    source,
    ...plugin,
    identity: {
      ...plugin.identity,
      sha256: checksum,
      ...(input.commit ? { commit: input.commit } : {}),
    },
    root: '/opt/malm/plugin',
    runtime,
  };
};
