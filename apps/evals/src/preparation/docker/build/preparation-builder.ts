import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { preparationBuilderRequestSchema } from '@malm/eval-contracts';
import { PreparationPodError } from '../../pod-mode.ts';
import { readBoundedStdin } from '../../../runtime/bounded-stdin.ts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { handleTerminationSignal, removeBuilderScratch } from './probe-build.ts';
import { outputRoot, readBuildArtifacts } from './builder-artifacts.ts';
import {
  buildCandidate,
  chooseRecipe,
  stageRuntimeFiles,
  stageSource,
  type BuilderRequest,
} from './builder-candidate.ts';
import { readBuilderResult } from './builder-result.ts';

// An interrupted build must not leak its `candidate-build-*` / `source-*` staging
// dirs, and must signal the running buildctl child so it does not outlive the pod.
let currentAbort: AbortController | undefined;
for (const [signal, code] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
] as const) {
  process.once(signal, () => {
    handleTerminationSignal(
      code,
      () => {
        currentAbort?.abort();
      },
      () => {
        removeBuilderScratch(outputRoot);
      },
    );
  });
}

const containersUnavailable = (message: string) =>
  new PreparationPodError('PREPARATION_POD_CONTAINERS_UNAVAILABLE', message);

const unsupportedLocalInterface = (request: BuilderRequest) =>
  request.interface.kind === 'mcp-stdio'
    ? request.record_cli || (request.source?.kind !== 'npm' && request.source?.kind !== 'pypi')
    : request.interface.kind !== 'cli' || !request.record_cli;

/** Refuse interfaces the isolated builder cannot prepare; returns the plugin interface, if any. */
const pluginSourceKinds = new Set(['npm', 'git-repository', 'marketplace', 'local']);

const requirePluginSource = (request: BuilderRequest) => {
  if (!pluginSourceKinds.has(request.source?.kind ?? '')) {
    throw containersUnavailable(
      'Isolated builder preparation loads a plugin from a pinned npm package, a public Git commit, a Claude Code marketplace commit or an uploaded folder.',
    );
  }
};

const validateRequest = (request: BuilderRequest) => {
  const plugin = request.interface.kind === 'plugin' ? request.interface : undefined;
  if (plugin) {
    requirePluginSource(request);
  }
  if (request.interface.kind !== 'mcp-http' && !plugin && unsupportedLocalInterface(request)) {
    throw containersUnavailable(
      'Isolated builder preparation currently requires a CLI interface with command recording, a stdio MCP server from an npm or Python package, a plugin, or a remote HTTP MCP server.',
    );
  }
  return plugin;
};

const builderAddress = () => {
  const address =
    process.env['MALM_PREPARATION_BUILDER_ADDRESS'] ?? 'unix:///builder/run/buildkitd.sock';
  if (!/^unix:\/\/\/[a-zA-Z0-9_./-]+$/u.test(address)) {
    throw new Error('Isolated preparation builder requires a Unix BuildKit endpoint.');
  }
  return address;
};

// A remote MCP server has no command and no source: its runtime is the agent base.
const interfaceCommand = (request: BuilderRequest) =>
  request.interface.kind === 'cli'
    ? request.interface
    : request.interface.kind === 'mcp-stdio'
      ? { command: request.interface.command, readiness_args: undefined }
      : { command: undefined, readiness_args: undefined };

const run = async (request: BuilderRequest) => {
  const plugin = validateRequest(request);
  const address = builderAddress();
  const { command, readiness_args: readinessArgs } = interfaceCommand(request);
  const abort = new AbortController();
  currentAbort = abort;
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(request.timeout_ms)]);
  await mkdir(outputRoot, { recursive: true, mode: 0o700 });
  const context = await mkdtemp(join(outputRoot, 'source-'));
  let output: string | undefined;
  let completed = false;
  try {
    const script = evaluationRuntimeFile('evidence/cli-recorder/cli-recorder.mjs');
    const recorderScript = await readFile(script);
    const recorderSha256 = createHash('sha256').update(recorderScript).digest('hex');
    const staged = await stageSource(request, context, signal);
    // Commands the CLI recorder wraps: a CLI's own command, or a plugin's declared requirements.
    const recorded = command ? [command] : (plugin?.commands ?? []);
    const recipe = await chooseRecipe({
      request,
      plugin,
      command,
      context,
      recorderSha256,
      staged,
    });
    await stageRuntimeFiles(script, context);
    const build = await buildCandidate({
      request,
      address,
      context,
      recipe,
      recorded,
      command,
      readinessArgs,
      signal,
    });
    output = build.directory;
    const artifacts = await readBuildArtifacts({
      build,
      recipe,
      diskBytes: request.disk_bytes,
      signal,
    });
    const result = await readBuilderResult({
      request,
      build,
      artifacts,
      command,
      recorded,
      recorderScript,
      staged,
    });
    completed = true;
    return result;
  } finally {
    currentAbort = undefined;
    await rm(context, { recursive: true, force: true });
    if (output && !completed) {
      await rm(output, { recursive: true, force: true });
    }
  }
};

try {
  const request = preparationBuilderRequestSchema.parse(
    parseJson(await readBoundedStdin(1024 ** 2, 'Builder input exceeds its allowance.')),
  );
  const result = await run(request);
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  const body =
    error instanceof PreparationPodError
      ? { error: error.code, message: error.message }
      : {
          error: 'PREPARATION_FAILED',
          message: error instanceof Error ? error.message : 'Isolated preparation builder failed.',
        };
  process.stderr.write(JSON.stringify(body) + '\n');
  process.exitCode = 1;
}
