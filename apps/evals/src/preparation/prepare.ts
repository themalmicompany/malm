import { canonicalJson, toJsonValue } from '@malm/contracts';
import { type EvalConfig, type PreparedEvalCandidate } from '@malm/eval-contracts';

import { resolveEvaluationEnvironment, loadEvaluationEnvironment } from '../credentials.ts';
import { createPreparationDirectory, savePreparedEvalCandidate } from '../storage/preparations.ts';
import { withPreparationDocker } from './docker/context.ts';
import { deferPodMcpDiscovery, inspectHttpMcp } from './interfaces/mcp.ts';
import { prepareNpmPackage } from './sources/npm/npm-package.ts';
import { preparePythonPackage } from './sources/python-package.ts';
import { prepareGoPackage } from './sources/go/go-package.ts';
import { prepareRustCrate } from './sources/rust/rust-crate.ts';
import { prepareGitRepository } from './sources/git-repository.ts';
import { prepareNativeExecutable } from './sources/native-executable/prepare-native-executable.ts';
import { ensureRuntimeImage } from './runtime/build-image.ts';
import { checkCliReadiness } from './interfaces/check-cli-readiness.ts';
import { checkShellPath, preserveShellPath } from './runtime/preserve-shell-path.ts';
import { preparationOptionsSchema } from './prepare.schema.ts';
import type { PreparationProgress, PreparationOptions } from './prepare.schema.ts';
import { prepareReviewRuntime } from '../execution/review/runtime/prepare-runtime.ts';
import { prepareCliRecorderRuntime } from './runtime/cli-recorder.ts';
import { retainPreparedImage } from './docker/build/export.ts';

/** How one preparation runs; every field is optional. */
type PreparationSettings = {
  onProgress?: PreparationProgress | undefined;
  environment?: NodeJS.ProcessEnv | undefined;
  options?: PreparationOptions | undefined;
  protectedAddresses?: readonly string[] | undefined;
  imageExport?: 'oci_v1' | undefined;
};

type Scoped = ReturnType<typeof preparationOptionsSchema.parse> | undefined;

type SourceInput = {
  evaluationDirectory: string;
  config: EvalConfig;
  preparationDirectory: string;
  environment: NodeJS.ProcessEnv;
  protectedAddresses: readonly string[];
};

const builderOnlyPlugin = () =>
  new Error(
    'Marketplace and folder plugins are prepared by the isolated builder. Run the eval on a server with the preparation builder.',
  );

const sourcePreparers: Record<
  NonNullable<EvalConfig['source']>['kind'],
  (input: SourceInput) => Promise<PreparedEvalCandidate>
> = {
  'git-repository': ({ config, preparationDirectory, environment }) =>
    prepareGitRepository({ config, preparationDirectory, environment }),
  go: ({ config, preparationDirectory, environment }) =>
    prepareGoPackage({ config, preparationDirectory, environment }),
  cargo: ({ config, preparationDirectory, environment }) =>
    prepareRustCrate({ config, preparationDirectory, environment }),
  local: (input) =>
    input.config.interface.kind === 'plugin'
      ? Promise.reject(builderOnlyPlugin())
      : prepareNativeExecutable(input),
  marketplace: () => Promise.reject(builderOnlyPlugin()),
  download: (input) => prepareNativeExecutable(input),
  pypi: ({ config, preparationDirectory, environment }) =>
    preparePythonPackage({ config, preparationDirectory, environment }),
  npm: ({ config, preparationDirectory, environment }) =>
    prepareNpmPackage({ config, preparationDirectory, environment }),
};

const saveCandidate = async (
  config: EvalConfig,
  candidate: PreparedEvalCandidate,
  run: { scoped: Scoped; imageExport: 'oci_v1' | undefined },
) => {
  if (run.imageExport) {
    if (!run.scoped) {
      throw new Error('Portable image export requires bounded preparation ownership.');
    }
    await retainPreparedImage(run.scoped, candidate);
  }
  await savePreparedEvalCandidate(config.evaluation_id, candidate, run.scoped);
};

const prepareReviewRuntimes = async (config: EvalConfig, scoped: Scoped) => {
  if (scoped && config.scenarios.some((scenario) => scenario.expectations?.length)) {
    for (const reviewer of new Map(config.agents.map((agent) => [agent.kind, agent])).values()) {
      await prepareReviewRuntime(reviewer);
    }
  }
};

type HttpMcpInterface = Extract<EvalConfig['interface'], { kind: 'mcp-http' }>;

const httpMcpDeferral = (config: EvalConfig, mcp: HttpMcpInterface) => {
  const connected = Object.values(config.env ?? {}).some((value) => value.kind === 'connection');
  if (connected) {
    return { kind: 'mcp' as const, tools: [], discovery: 'deferred' as const };
  }
  return mcp.auth ? deferPodMcpDiscovery() : undefined;
};

/** The target credential as an auth header value, unless discovery is deferred. */
const httpMcpAuth = (
  config: EvalConfig,
  mcp: HttpMcpInterface,
  run: { deferred: boolean; environment: NodeJS.ProcessEnv },
) => {
  const { auth } = mcp;
  const credentialName = auth?.key_env;
  const credentialValue =
    credentialName && !run.deferred
      ? resolveEvaluationEnvironment(config, [credentialName], run.environment)[credentialName]
      : undefined;
  return auth && credentialValue
    ? { auth: { header: auth.header, value: `${auth.prefix ?? ''}${credentialValue}` } }
    : {};
};

const prepareHttpMcp = async (
  config: EvalConfig,
  mcp: HttpMcpInterface,
  run: {
    preparationDirectory: string;
    environment: NodeJS.ProcessEnv;
    onProgress: PreparationProgress | undefined;
  },
): Promise<PreparedEvalCandidate> => {
  const { auth, server_name: name, url } = mcp;
  const deferral = httpMcpDeferral(config, mcp);
  const header = httpMcpAuth(config, mcp, {
    deferred: deferral !== undefined,
    environment: run.environment,
  });
  run.onProgress?.('building-image');
  const runtime = await ensureRuntimeImage(config, run.preparationDirectory);
  const inspection = deferral ?? (await inspectHttpMcp({ runtime, url, ...header }));
  return {
    kind: 'mcp-http',
    runtime,
    identity: { name },
    inspection: Array.isArray(inspection) ? { kind: 'mcp', tools: inspection } : inspection,
    name,
    url,
    ...(auth ? { auth } : {}),
  };
};

/** Keep or check the command's shell PATH; prepared paths are checked, others preserved. */
const settleShellPath = async (
  config: EvalConfig & { source: NonNullable<EvalConfig['source']> },
  candidate: PreparedEvalCandidate,
  preparationDirectory: string,
) => {
  if (candidate.kind === 'mcp-http' || candidate.kind === 'plugin') {
    return;
  }
  const nativeCli =
    candidate.kind === 'cli' &&
    (config.source.kind === 'local' || config.source.kind === 'download');
  const preparedPath = nativeCli || config.source.kind === 'npm';
  candidate.runtime = await (preparedPath
    ? checkShellPath(candidate.runtime, candidate.command)
    : preserveShellPath(candidate.runtime, preparationDirectory, candidate.command));
};

const prepareSourceCandidate = async (input: SourceInput) => {
  const { config, preparationDirectory } = input;
  const { source } = config;
  if (source === undefined) {
    throw new Error('CLI and stdio MCP require a source. Set source in eval.json and retry setup.');
  }
  const candidate = await sourcePreparers[source.kind](input);
  await settleShellPath({ ...config, source }, candidate, preparationDirectory);
  if (config.interface.kind === 'cli' && config.interface.readiness_args) {
    await checkCliReadiness(candidate, config.interface.readiness_args);
  }
  return prepareCliRecorderRuntime(config, candidate, preparationDirectory);
};

export const prepareEvaluation = async (
  evaluationDirectory: string,
  config: EvalConfig,
  settings: PreparationSettings = {},
): Promise<PreparedEvalCandidate> => {
  const { onProgress, options, protectedAddresses = [], imageExport } = settings;
  const scoped = options ? preparationOptionsSchema.parse(options) : undefined;
  if (scoped && scoped.owner.config_sha256 !== canonicalJson(toJsonValue(config)).hash) {
    throw new Error('Scoped preparation configuration changed.');
  }
  const loaded = await loadEvaluationEnvironment(
    evaluationDirectory,
    settings.environment ?? process.env,
  );
  const environment = loaded.values;
  onProgress?.('starting');
  const preparationDirectory = await createPreparationDirectory(config.evaluation_id, scoped);
  return withPreparationDocker(scoped, async () => {
    await prepareReviewRuntimes(config, scoped);
    if (config.interface.kind !== 'mcp-http') {
      onProgress?.('building-image');
    }
    const candidate =
      config.interface.kind === 'mcp-http'
        ? await prepareHttpMcp(config, config.interface, {
            preparationDirectory,
            environment,
            onProgress,
          })
        : await prepareSourceCandidate({
            evaluationDirectory,
            config,
            preparationDirectory,
            environment,
            protectedAddresses,
          });
    await saveCandidate(config, candidate, { scoped, imageExport });
    onProgress?.('completed');
    return candidate;
  });
};
