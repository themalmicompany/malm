import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { preparationBuilderResultSchema } from '@malm/eval-contracts';
import { cliRecorderMetadata } from '../../runtime/cli-recorder.ts';
import { rustInstallationSchema } from '../../sources/rust/rust-crate.schema.ts';
import { npmPackageDetailsSchema } from '../../sources/npm/prepare-package-archive.schema.ts';
import { installedPackageSchema } from '../../sources/python-package.schema.ts';
import { PLUGIN_ROOT } from './plugin-recipe.ts';
import { inspectPluginTree } from './plugin-inspection.ts';
import { pluginTreeSchema } from './plugin-inspection.schema.ts';
import { verifyPythonIdentity } from './python-identity.ts';
import type { BuildArtifacts, PreparationBuild } from './builder-artifacts.ts';
import type { BuilderRequest, PluginInterface, StagedSource } from './builder-candidate.ts';

type BuilderSource = NonNullable<BuilderRequest['source']>;
type SourceOf<Kind extends BuilderSource['kind']> = Extract<BuilderSource, { kind: Kind }>;
type Identity = { name: string; version?: string; sha256?: string; commit?: string };

export type ResultInput = {
  request: BuilderRequest;
  build: PreparationBuild;
  artifacts: BuildArtifacts;
  command: string | undefined;
  recorded: string[];
  recorderScript: Buffer;
  staged: StagedSource;
};

const probe = (build: PreparationBuild, name: string) =>
  readFile(join(build.probesDirectory, name), 'utf8');

const candidateRuntime = ({ build, request }: ResultInput) => ({
  kind: 'docker' as const,
  image: `malm-candidate@${build.digest}`,
  image_id: build.configDigest,
  platform: request.runtime_base.platform,
  agent_installations: request.runtime_base.installations,
  working_directory: '/workspace',
});

const parseResult = ({ build, artifacts }: ResultInput, candidate: unknown) =>
  preparationBuilderResultSchema.parse({
    digest: build.digest,
    config_digest: build.configDigest,
    archive: artifacts.archive,
    probes: artifacts.probes,
    candidate,
  });

const remoteResult = (
  input: ResultInput,
  { server_name: name, url, auth }: Extract<BuilderRequest['interface'], { kind: 'mcp-http' }>,
) =>
  parseResult(input, {
    kind: 'mcp-http',
    identity: { name },
    runtime: candidateRuntime(input),
    // The builder cannot reach the server, and its credentials never enter a pod.
    inspection: { kind: 'mcp', tools: [], discovery: 'deferred' },
    name,
    url,
    ...(auth ? { auth } : {}),
  });

type PluginSource = SourceOf<'npm' | 'git-repository' | 'marketplace' | 'local'>;

/** The commit a Git or marketplace plugin is pinned to. */
const pinnedCommit = (source: PluginSource) =>
  source.kind === 'git-repository'
    ? source.revision
    : source.kind === 'marketplace'
      ? source.marketplace.revision
      : undefined;

/** npm and marketplace pin a version; a Git or folder plugin reports its manifest's. */
const pluginIdentity = (
  source: PluginSource,
  inspected: { identity: { name: string; version?: string | undefined } },
  sha256: string,
) => {
  const version =
    source.kind === 'npm' || source.kind === 'marketplace'
      ? source.version
      : inspected.identity.version;
  const commit = pinnedCommit(source);
  return {
    name: inspected.identity.name,
    ...(version ? { version } : {}),
    sha256,
    ...(commit ? { commit } : {}),
    // Recorded with the digest so the report says where the loaded plugin came from.
    source,
  };
};

const pluginResult = async (input: ResultInput, plugin: PluginInterface, source: PluginSource) => {
  const { build, recorded, recorderScript, request } = input;
  const tree = pluginTreeSchema.parse(parseJson(await probe(build, 'file-0')));
  // npm records `<sha256>  candidate.tgz`; a file plugin records its snapshot digest.
  const hash = (await probe(build, 'file-1')).trim().split(' ')[0];
  if (
    (source.kind === 'npm' && (tree.name !== source.package || tree.version !== source.version)) ||
    !hash ||
    !/^[a-f0-9]{64}$/u.test(hash)
  ) {
    throw new Error('The offline solve did not verify the selected plugin identity.');
  }
  const inspected = await inspectPluginTree(tree, plugin);
  return parseResult(input, {
    kind: 'plugin',
    source,
    ...inspected,
    identity: pluginIdentity(source, inspected, hash),
    root: PLUGIN_ROOT,
    runtime: {
      ...candidateRuntime(input),
      ...(recorded.length
        ? {
            cli_recorder: cliRecorderMetadata(
              request.runtime_base.digest,
              recorded,
              recorderScript,
            ),
          }
        : {}),
    },
  });
};

const gitIdentity = async (
  build: PreparationBuild,
  source: SourceOf<'git-repository'>,
  command: string,
): Promise<Identity> => {
  const hash = (await probe(build, 'file-0')).trim();
  if (!/^[a-f0-9]{64}$/u.test(hash)) {
    throw new Error('The offline solve did not retain the Git snapshot identity.');
  }
  return { name: command, commit: source.revision, sha256: hash };
};

const npmIdentity = async (build: PreparationBuild, source: SourceOf<'npm'>): Promise<Identity> => {
  const details = npmPackageDetailsSchema.parse(parseJson(await probe(build, 'file-0')));
  const hash = (await probe(build, 'file-1')).split(' ')[0];
  if (
    details.name !== source.package ||
    details.version !== source.version ||
    !hash ||
    !/^[a-f0-9]{64}$/u.test(hash)
  ) {
    throw new Error('The offline solve did not verify the selected npm package identity.');
  }
  return { ...details, sha256: hash };
};

const pypiIdentity = async (
  build: PreparationBuild,
  source: SourceOf<'pypi'>,
): Promise<Identity> => {
  const details = installedPackageSchema.parse(parseJson(await probe(build, 'file-0')));
  if (!verifyPythonIdentity(details, source)) {
    throw new Error('The offline solve did not verify the selected Python package identity.');
  }
  return details;
};

const compiledIdentity = async (
  build: PreparationBuild,
  source: SourceOf<'go' | 'cargo'>,
): Promise<Identity> => {
  const report = await probe(build, 'file-0');
  const hash = (await probe(build, 'file-1')).split(' ')[0];
  const isGo = source.kind === 'go';
  const confirmed = isGo
    ? report.includes(`\tmod\t${source.module}\t${source.version}\t`)
    : Object.keys(rustInstallationSchema.parse(parseJson(report)).installs).some((name) =>
        name.startsWith(`${source.package} ${source.version} (`),
      );
  if (!confirmed || !hash || !/^[a-f0-9]{64}$/u.test(hash)) {
    throw new Error('The offline solve did not verify the selected compiled package identity.');
  }
  return {
    name: isGo ? source.package : source.package,
    version: source.version,
    sha256: hash,
  };
};

const stagedIdentity = async (
  build: PreparationBuild,
  stagedSha256: string,
  command: string,
): Promise<Identity> => {
  const hash = (await probe(build, 'file-0')).split(' ')[0];
  if (!hash || !/^[a-f0-9]{64}$/u.test(hash) || hash !== stagedSha256) {
    throw new Error('The offline solve did not install the verified executable bytes.');
  }
  return { name: command, sha256: hash };
};

const packageIdentity = (
  { build, staged }: ResultInput,
  source: BuilderSource,
  command: string,
): Promise<Identity> | Identity => {
  if (source.kind === 'git-repository') {
    return gitIdentity(build, source, command);
  }
  if (source.kind === 'npm') {
    return npmIdentity(build, source);
  }
  if (source.kind === 'pypi') {
    return pypiIdentity(build, source);
  }
  if (source.kind === 'go' || source.kind === 'cargo') {
    return compiledIdentity(build, source);
  }
  if (staged.sha256 !== undefined) {
    return stagedIdentity(build, staged.sha256, command);
  }
  return { name: command };
};

const packageResult = async (input: ResultInput, source: BuilderSource, command: string) => {
  const { request, recorderScript } = input;
  const identity = await packageIdentity(input, source, command);
  const runtime = candidateRuntime(input);
  return parseResult(
    input,
    request.interface.kind === 'mcp-stdio'
      ? {
          kind: 'mcp-stdio',
          identity,
          source,
          runtime,
          command,
          args: request.interface.args ?? [],
          name: request.interface.server_name,
          // The builder holds no target credentials, so it cannot start the server to list tools.
          inspection: {
            kind: 'mcp',
            tools: [],
            discovery: 'deferred',
            discovery_reason: 'pod-credential-boundary',
          },
        }
      : {
          kind: 'cli',
          identity,
          source,
          runtime: {
            ...runtime,
            cli_recorder: cliRecorderMetadata(
              request.runtime_base.digest,
              [command],
              recorderScript,
            ),
          },
          command,
          args: [],
          inspection: { kind: 'cli', command },
        },
  );
};

const isPluginSource = (source: BuilderSource): source is PluginSource =>
  ['npm', 'git-repository', 'marketplace', 'local'].includes(source.kind);

/** Verify the probed identity against the request and shape the prepared candidate it describes. */
export const readBuilderResult = (input: ResultInput) => {
  const { interface: face, source } = input.request;
  if (face.kind === 'mcp-http') {
    return remoteResult(input, face);
  }
  if (face.kind === 'plugin' && source && isPluginSource(source)) {
    return pluginResult(input, face, source);
  }
  if (!source || !input.command) {
    throw new Error('A CLI preparation requires its source and command.');
  }
  return packageResult(input, source, input.command);
};
