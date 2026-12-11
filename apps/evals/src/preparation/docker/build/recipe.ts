import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { executableName } from '@malm/eval-contracts';
import type { preparationBuilderRequestSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { PreparationPodError } from '../../pod-mode.ts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { buildRecipe } from '../../projects/build-project.ts';
import { goPackageRecipe } from '../../sources/go/go-package.ts';
import { npmIsolationFlags } from './npm-isolation.ts';
import { rustCrateRecipe } from '../../sources/rust/rust-crate.ts';
import { npmCommandProof, pythonCommandProof } from './package-command.ts';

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

/** Marketplace sources load plugins only (`plugin-recipe.ts`), never commands. */
type BuilderSource = Exclude<NonNullable<BuilderRequest['source']>, { kind: 'marketplace' }>;
type SourceOf<Kind extends BuilderSource['kind']> = Extract<BuilderSource, { kind: Kind }>;

/** What a candidate recipe is built from. */
export type RecipeInput = {
  source: BuilderSource;
  command: string;
  context: string;
  recorderSha256: string | undefined;
  localSourceFile?: string | undefined;
  localInterpreter?: string | undefined;
};

const compiledPathOf = (command: string) => `/opt/malm/candidate-bin/.malm-real-${command}`;

const gitRecipe = async (
  source: SourceOf<'git-repository'>,
  { command, context }: RecipeInput,
): Promise<Recipe> => {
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
    'directory',
    source.revision,
    source.directory ?? '',
    ...(source.include ?? []),
  ]);
  const binary = ['go', 'rust', 'binary'].includes(source.build.kind)
    ? compiledPathOf(command)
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
};

const npmRecipe = (source: SourceOf<'npm'>, { command, recorderSha256 }: RecipeInput): Recipe => {
  // Without the recorder (stdio MCP) the real executable stays at the command's own path.
  const realPrefix = recorderSha256 === undefined ? '' : '.malm-real-';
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
};

const pypiRecipe = async (
  source: SourceOf<'pypi'>,
  { command, recorderSha256 }: RecipeInput,
): Promise<Recipe> => {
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
};

const goRecipe = (source: SourceOf<'go'>, { command }: RecipeInput): Recipe => {
  if (source.package !== source.module && !source.package.startsWith(`${source.module}/`)) {
    throw new Error(
      'The Go package must belong to its module and install the candidate executable.',
    );
  }
  return {
    sourceRecipe: goPackageRecipe(source, command, 'malm-base AS installed'),
    files: [
      { path: '/opt/malm/go-build.txt', kind: 'cat' },
      { path: compiledPathOf(command), kind: 'sha256sum' },
    ],
  };
};

const cargoRecipe = (source: SourceOf<'cargo'>, { command }: RecipeInput): Recipe => ({
  sourceRecipe: rustCrateRecipe(source, command, 'malm-base AS installed'),
  files: [
    { path: '/opt/malm/rust-build/install.json', kind: 'cat' },
    { path: compiledPathOf(command), kind: 'sha256sum' },
  ],
  dynamicExecutable: compiledPathOf(command),
});

const stagedExecutableRecipe = ({
  command,
  localSourceFile,
  localInterpreter,
}: RecipeInput): Recipe => {
  if (!localSourceFile) {
    throw new PreparationPodError(
      'PREPARATION_LOCAL_SOURCE_INVALID',
      'The executable was not staged for the builder.',
    );
  }
  const executable = executableName.parse(command);
  const compiledPath = compiledPathOf(command);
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
};

/**
 * Build the source stages for a candidate. Identity proofs and file probes run in
 * a separate `FROM malm-tools` proof stage that binds the candidate read-only at
 * `/c` and reads every fact as data; no Malm tool ever executes inside the
 * candidate, so a hostile tenant cannot forge identity through its own loader,
 * libc, `/bin/sh` or interpreter.
 */
export const recipeFor = async (input: RecipeInput): Promise<Recipe> => {
  const { source } = input;
  switch (source.kind) {
    case 'git-repository':
      return gitRecipe(source, input);
    case 'npm':
      return npmRecipe(source, input);
    case 'pypi':
      return pypiRecipe(source, input);
    case 'go':
      return goRecipe(source, input);
    case 'cargo':
      return cargoRecipe(source, input);
    case 'local':
    case 'download':
      return stagedExecutableRecipe(input);
  }
};
