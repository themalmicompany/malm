import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { executableName } from '@malm/eval-contracts';
import type { PluginFormat, preparationBuilderRequestSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { PreparationPodError } from '../../pod-mode.ts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { buildRecipe } from '../../projects/build-project.ts';
import { goPackageRecipe } from '../../sources/go/go-package.ts';
import { npmIsolationFlags } from './npm-isolation.ts';
import { rustCrateRecipe } from '../../sources/rust/rust-crate.ts';
import { npmCommandProof, pluginTreeProof, pythonCommandProof } from './package-command.ts';

type BuilderRequest = z.infer<typeof preparationBuilderRequestSchema>;

/** A candidate file read as data (cat or sha256sum) in the proof stage. */
export type ProbeFile = { path: string; kind: 'cat' | 'sha256sum' };

/**
 * An identity proof that runs in the proof stage (`FROM malm-tools`), reading the
 * candidate as data at `/c`. It writes the verified `{name, version}` JSON to
 * `/malm-probes/file-0`.
 */
export type DataProof = { script: string; args: readonly string[] };

/** The controller-generated source recipe plus the proof facts it relies on. */
export type Recipe = {
  sourceRecipe: string;
  git?: { url: string; revision: string };
  files?: readonly ProbeFile[];
  dynamicExecutable?: string;
  proof?: DataProof;
  /** Candidate instructions placed last, after the recorder, so tenant code cannot rewrite them. */
  facts?: readonly string[];
};

export const packageArguments = (args: Record<string, string>) =>
  Object.entries(args)
    .map(([name, value]) => `ARG ${name}=${value}`)
    .join('\n');

/**
 * The candidate base image PATH (`node:22-bookworm-slim`). The CLI recorder wraps
 * the first `<command>` this PATH resolves (`cli-recorder.ts`), so the npm and
 * Python proofs walk the same directories in order and require that the first hit
 * is the proved, recorder-wrapped path. This value comes from Malm's own recipe
 * and the pinned base image config — never from a file the tenant controls.
 */
export const CANDIDATE_BASE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** The installed Python candidate's PATH: its venv bin precedes the base PATH. */
export const PYTHON_CANDIDATE_PATH = `/opt/malm/candidate-python/bin:${CANDIDATE_BASE_PATH}`;

/**
 * Build the source stages for a candidate. Identity proofs and file probes run in
 * a separate `FROM malm-tools` proof stage that binds the candidate read-only at
 * `/c` and reads every fact as data; no Malm tool ever executes inside the
 * candidate, so a hostile tenant cannot forge identity through its own loader,
 * libc, `/bin/sh` or interpreter.
 */
export const recipeFor = async (
  source: NonNullable<BuilderRequest['source']>,
  command: string,
  context: string,
  recorderSha256: string | undefined,
  localSourceFile?: string,
  localInterpreter?: string,
): Promise<Recipe> => {
  // Without the recorder (stdio MCP) the real executable stays at the command's own path.
  const realPrefix = recorderSha256 === undefined ? '' : '.malm-real-';
  const compiledPath = `/opt/malm/candidate-bin/.malm-real-${command}`;
  switch (source.kind) {
    case 'git-repository': {
      if (!source.build) {
        throw new Error('Git preparation requires a source build.');
      }
      await cp(
        evaluationRuntimeFile('preparation/projects/snapshot-public-git.mjs'),
        join(context, 'snapshot-public-git.mjs'),
      );
      const snapshot = JSON.stringify([
        'node',
        '/snapshot-public-git.mjs',
        source.revision,
        source.directory ?? '',
        ...source.include,
      ]);
      const binary = ['go', 'rust', 'binary'].includes(source.build.kind)
        ? compiledPath
        : undefined;
      return {
        sourceRecipe: [
          'FROM malm-base AS selected-project',
          'USER root',
          'COPY snapshot-public-git.mjs /snapshot-public-git.mjs',
          `RUN --network=none --mount=from=malm-git,target=/source ${snapshot}`,
          buildRecipe(
            source.build,
            command,
            'malm-base',
            '--from=selected-project /selected/',
            ' AS installed',
          ),
        ].join('\n'),
        git: { url: source.url, revision: source.revision },
        facts: ['COPY --from=selected-project /project-sha256 /opt/malm/project-sha256'],
        files: [
          { path: '/opt/malm/project-sha256', kind: 'cat' },
          ...(binary ? [{ path: binary, kind: 'sha256sum' as const }] : []),
        ],
        ...(binary ? { dynamicExecutable: binary } : {}),
      };
    }
    case 'npm': {
      const flags = npmIsolationFlags(source.package);
      return {
        sourceRecipe: [
          'FROM malm-base AS pack',
          'USER root',
          'WORKDIR /pack',
          `RUN ${JSON.stringify(['npm', 'pack', '--ignore-scripts', ...flags, `${source.package}@${source.version}`])}`,
          'RUN mv ./*.tgz ./candidate.tgz && tar -xOzf candidate.tgz package/package.json > npm-package.json && sha256sum candidate.tgz > npm-sha256',
          'FROM malm-base AS installed',
          'USER root',
          `RUN --mount=from=pack,src=/pack,target=/pack ${JSON.stringify([
            '/bin/sh',
            '-ec',
            'npm install --global --foreground-scripts --no-audit --no-fund "$@" /pack/candidate.tgz',
            'install-public-package',
            ...flags,
          ])}`,
        ].join('\n'),
        facts: [
          'COPY --from=pack /pack/npm-package.json /opt/malm/npm-package.json',
          'COPY --from=pack /pack/npm-sha256 /opt/malm/npm-sha256',
        ],
        proof: {
          script: npmCommandProof,
          args: [
            '/c/usr/local/lib/node_modules',
            source.package,
            source.version,
            command,
            `/c/usr/local/bin/${realPrefix}${command}`,
            '/c/opt/malm/npm-package.json',
            '/c',
            `/c/usr/local/bin/${command}`,
            CANDIDATE_BASE_PATH,
            recorderSha256 ?? '',
            '/malm-probes/file-0',
          ],
        },
        files: [{ path: '/opt/malm/npm-sha256', kind: 'cat' }],
      };
    }
    case 'pypi': {
      const sourceRecipe = await readFile(
        evaluationRuntimeFile('preparation/sources/python-package.Dockerfile'),
        'utf8',
      );
      const recipe = sourceRecipe.replace(
        'ARG BASE_IMAGE\nFROM ${BASE_IMAGE}',
        'FROM malm-base AS installed',
      );
      return {
        sourceRecipe: recipe.replace(
          'ARG PACKAGE\nARG VERSION\nARG COMMAND',
          packageArguments({
            PACKAGE: source.package,
            VERSION: source.version,
            COMMAND: command,
          }),
        ),
        proof: {
          script: pythonCommandProof,
          args: [
            '/c/opt/malm/candidate-python/lib',
            source.package,
            source.version,
            command,
            '/c/opt/malm/candidate-python/bin',
            '/c',
            PYTHON_CANDIDATE_PATH,
            recorderSha256 ?? '',
            '/malm-probes/file-0',
          ],
        },
        files: [{ path: '/opt/malm/python-installation.json', kind: 'cat' }],
      };
    }
    case 'go': {
      if (source.package !== source.module && !source.package.startsWith(`${source.module}/`)) {
        throw new Error(
          'The Go package must belong to its module and install the candidate executable.',
        );
      }
      return {
        sourceRecipe: goPackageRecipe(source, command, 'malm-base AS installed'),
        files: [
          { path: '/opt/malm/go-build.txt', kind: 'cat' },
          { path: compiledPath, kind: 'sha256sum' },
        ],
      };
    }
    case 'cargo': {
      return {
        sourceRecipe: rustCrateRecipe(source, command, 'malm-base AS installed'),
        files: [
          { path: '/opt/malm/rust-build/install.json', kind: 'cat' },
          { path: compiledPath, kind: 'sha256sum' },
        ],
        dynamicExecutable: compiledPath,
      };
    }
    case 'local':
    case 'download': {
      if (!localSourceFile) {
        throw new PreparationPodError(
          'PREPARATION_LOCAL_SOURCE_INVALID',
          'The executable was not staged for the builder.',
        );
      }
      const executable = executableName.parse(command);
      return {
        sourceRecipe: [
          'FROM malm-base AS installed',
          'USER root',
          `RUN ! command -v ${executable}`,
          `COPY ${localSourceFile} /opt/malm/candidate-bin/${executable}`,
          `RUN chmod 0555 /opt/malm/candidate-bin/${executable}`,
          'ENV PATH="/opt/malm/candidate-bin:$PATH"',
          'USER malm',
        ].join('\n'),
        files: [{ path: compiledPath, kind: 'sha256sum' }],
        // A static ET_EXEC has no PT_INTERP; probing it with ld-linux --list segfaults.
        ...(localInterpreter ? { dynamicExecutable: compiledPath } : {}),
      };
    }
  }
};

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
