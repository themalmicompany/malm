import { constants } from 'node:fs';
import {
  chmod,
  cp,
  mkdir,
  open,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import { parseJson } from '@malm/contracts';
import {
  preparationBuilderRequestSchema,
  preparationBuilderResultSchema,
  preparationLocalSourcePath,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { PreparationPodError } from '../../pod-mode.ts';
import { readBoundedStdin } from '../../../runtime/bounded-stdin.ts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { cliRecorderInstructions, cliRecorderMetadata } from '../../runtime/cli-recorder.ts';
import { rustInstallationSchema } from '../../sources/rust/rust-crate.schema.ts';
import { npmPackageDetailsSchema } from '../../sources/npm/prepare-package-archive.schema.ts';
import { installedPackageSchema } from '../../sources/python-package.schema.ts';
import {
  DiskAllowanceError,
  handleTerminationSignal,
  removeBuilderScratch,
  runPreparationBuild,
} from './probe-build.ts';
import { npmPluginRecipe, PLUGIN_ROOT, recipeFor, type Recipe } from './recipe.ts';
import { inspectPluginTree } from './plugin-inspection.ts';
import { pluginTreeSchema } from './plugin-inspection.schema.ts';
import { fetchBuilderDownloadSource } from './download-source.ts';
import { readBuilderLocalSource } from './local-source.ts';
import { MALM_TOOLS_STAGE, recorderTooling } from './malm-tools.ts';
import { verifyPythonIdentity } from './python-identity.ts';

const outputRoot = '/builder/outputs';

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

type BuilderRequest = z.infer<typeof preparationBuilderRequestSchema>;

const fact = async (path: string, limit: number, signal: AbortSignal) => {
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size <= 0 || before.size > limit) {
      throw new Error('Unsafe or out-of-budget builder artifact.');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > before.size) {
        throw new Error('Builder artifact grew after the solve.');
      }
      hash.update(buffer);
    }
    const after = await file.stat();
    if (
      bytes !== before.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw new Error('Builder artifact changed after the solve.');
    }
    return { path: relative(outputRoot, path), sha256: hash.digest('hex'), bytes };
  } finally {
    await file.close();
  }
};

const run = async (request: BuilderRequest) => {
  const remote = request.interface.kind === 'mcp-http';
  const stdio = request.interface.kind === 'mcp-stdio';
  const plugin = request.interface.kind === 'plugin' ? request.interface : undefined;
  if (plugin && request.source?.kind !== 'npm') {
    throw new PreparationPodError(
      'PREPARATION_POD_CONTAINERS_UNAVAILABLE',
      'Isolated builder preparation loads a plugin only from a pinned npm package.',
    );
  }
  if (
    !remote &&
    !plugin &&
    (stdio
      ? request.record_cli || (request.source?.kind !== 'npm' && request.source?.kind !== 'pypi')
      : request.interface.kind !== 'cli' || !request.record_cli)
  ) {
    throw new PreparationPodError(
      'PREPARATION_POD_CONTAINERS_UNAVAILABLE',
      'Isolated builder preparation currently requires a CLI interface with command recording, a stdio MCP server from an npm or Python package, an npm plugin, or a remote HTTP MCP server.',
    );
  }
  const address =
    process.env['MALM_PREPARATION_BUILDER_ADDRESS'] ?? 'unix:///builder/run/buildkitd.sock';
  if (!/^unix:\/\/\/[a-zA-Z0-9_./-]+$/u.test(address)) {
    throw new Error('Isolated preparation builder requires a Unix BuildKit endpoint.');
  }
  // A remote MCP server has no command and no source: its runtime is the agent base.
  const { command, readiness_args: readinessArgs } =
    request.interface.kind === 'cli'
      ? request.interface
      : request.interface.kind === 'mcp-stdio'
        ? { command: request.interface.command, readiness_args: undefined }
        : { command: undefined, readiness_args: undefined };
  const { source, runtime_base: base } = request;
  const abort = new AbortController();
  currentAbort = abort;
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(request.timeout_ms)]);
  await mkdir(outputRoot, { recursive: true, mode: 0o700 });
  const context = await mkdtemp(join(outputRoot, 'source-'));
  let output: string | undefined;
  let completed = false;
  const localSourceFile = 'local-source';
  try {
    const script = evaluationRuntimeFile('evidence/cli-recorder/cli-recorder.mjs');
    const recorderScript = await readFile(script);
    const recorderSha256 = createHash('sha256').update(recorderScript).digest('hex');
    let stagedLocalSource: string | undefined;
    let localInterpreter: string | undefined;
    let stagedSha256: string | undefined;
    if (source?.kind === 'local') {
      if (!request.local_source) {
        throw new PreparationPodError(
          'PREPARATION_LOCAL_SOURCE_INVALID',
          'The builder request is missing the verified local executable checksum and size.',
        );
      }
      const local = await readBuilderLocalSource(
        preparationLocalSourcePath,
        request.local_source,
        base.platform,
        signal,
      );
      await writeFile(join(context, localSourceFile), local.body, { mode: 0o600, flag: 'wx' });
      stagedLocalSource = localSourceFile;
      stagedSha256 = request.local_source.sha256;
      localInterpreter = local.interpreter;
    } else if (source?.kind === 'download') {
      const downloaded = await fetchBuilderDownloadSource(source, base.platform, signal);
      await writeFile(join(context, localSourceFile), downloaded.body, { mode: 0o600, flag: 'wx' });
      stagedLocalSource = localSourceFile;
      stagedSha256 = source.sha256;
      localInterpreter = downloaded.interpreter;
    }
    // Commands the CLI recorder wraps: a CLI's own command, or a plugin's declared requirements.
    const recorded = command ? [command] : (plugin?.commands ?? []);
    const recipe: Recipe =
      plugin && source?.kind === 'npm'
        ? npmPluginRecipe(source, plugin.format)
        : source && command
          ? await recipeFor(
              source,
              command,
              context,
              // A stdio server keeps its real executable: the recorder buffers output through pipes.
              stdio ? undefined : recorderSha256,
              stagedLocalSource,
              localInterpreter,
            )
          : { sourceRecipe: 'FROM malm-base AS installed' };
    await cp(script, join(context, 'cli-recorder.mjs'));
    const mcpReadiness = join(context, 'mcp-readiness-check');
    await cp(evaluationRuntimeFile('preparation/interfaces/mcp-readiness'), mcpReadiness, {
      recursive: true,
    });
    // The sealed runtime is read-only (0555 dirs); make the copied directory
    // writable so the finally-block cleanup can unlink its files.
    await chmod(mcpReadiness, 0o700);
    const candidateRecipe = [
      MALM_TOOLS_STAGE,
      recipe.sourceRecipe,
      'FROM installed AS candidate',
      'USER root',
      'RUN printf \'export PATH="%s:$PATH"\\n\' "$PATH" > /etc/profile.d/malm-candidate-path.sh',
      ...(recorded.length && !stdio ? cliRecorderInstructions(recorded, recorderTooling) : []),
      // Facts written last, after the recorder, so tenant code cannot rewrite them.
      ...(recipe.facts ?? []),
      'WORKDIR /workspace',
      '',
    ].join('\n');
    let result: Awaited<ReturnType<typeof runPreparationBuild>>;
    try {
      result = await runPreparationBuild({
        build: {
          address,
          platform: base.platform,
          context,
          ...(recipe.git ? { git: recipe.git } : {}),
        },
        directory: outputRoot,
        stageBaseScript: evaluationRuntimeFile('preparation/docker/build/stage_base.py'),
        runtimeBase: { ...base, unpackedBytes: base.unpacked_bytes },
        diskBytes: request.disk_bytes,
        candidateRecipe,
        probes: {
          ...(command ? { command } : {}),
          workdir: '/workspace',
          ...(recipe.files ? { files: recipe.files } : {}),
          ...(recipe.dynamicExecutable ? { dynamicExecutable: recipe.dynamicExecutable } : {}),
          ...(recipe.proof ? { proof: recipe.proof } : {}),
          ...(readinessArgs ? { readinessArgs } : {}),
        },
        timeoutMs: request.timeout_ms,
        signal,
      });
    } catch (error) {
      if (error instanceof DiskAllowanceError) {
        throw new PreparationPodError(error.code, error.message);
      }
      throw error;
    }
    output = result.directory;
    const archive = await fact(result.archive, request.disk_bytes, signal);
    const marker = join(result.probesDirectory, 'verified');
    const fileCount = (recipe.files?.length ?? 0) + (recipe.proof ? 1 : 0);
    const names = [
      'verified',
      ...Array.from({ length: fileCount }, (_, index) => `file-${String(index)}`),
    ];
    const entries = await readdir(result.probesDirectory);
    if (entries.length !== names.length || names.some((name) => !entries.includes(name))) {
      throw new Error('Unexpected artifact inventory from the offline solve.');
    }
    const probes = [];
    let remainingBytes = request.disk_bytes - archive.bytes;
    for (const name of names) {
      const probe = await fact(
        join(result.probesDirectory, name),
        Math.min(remainingBytes, 128 * 1024 ** 2),
        signal,
      );
      remainingBytes -= probe.bytes;
      probes.push(probe);
    }
    if ((await readFile(marker, 'utf8')) !== 'verified\n') {
      throw new Error('The offline solve did not verify the candidate.');
    }
    if (request.interface.kind === 'mcp-http') {
      const { server_name: name, url, auth } = request.interface;
      const remoteResult = preparationBuilderResultSchema.parse({
        digest: result.digest,
        config_digest: result.configDigest,
        archive,
        probes,
        candidate: {
          kind: 'mcp-http',
          identity: { name },
          runtime: {
            kind: 'docker',
            image: `malm-candidate@${result.digest}`,
            image_id: result.configDigest,
            platform: base.platform,
            agent_installations: base.installations,
            working_directory: '/workspace',
          },
          // The builder cannot reach the server, and its credentials never enter a pod.
          inspection: { kind: 'mcp', tools: [], discovery: 'deferred' },
          name,
          url,
          ...(auth ? { auth } : {}),
        },
      });
      completed = true;
      return remoteResult;
    }
    if (plugin && source?.kind === 'npm') {
      const tree = pluginTreeSchema.parse(
        parseJson(await readFile(join(result.probesDirectory, 'file-0'), 'utf8')),
      );
      const hash = (await readFile(join(result.probesDirectory, 'file-1'), 'utf8')).split(' ')[0];
      if (
        tree.name !== source.package ||
        tree.version !== source.version ||
        !hash ||
        !/^[a-f0-9]{64}$/u.test(hash)
      ) {
        throw new Error('The offline solve did not verify the selected npm plugin identity.');
      }
      const inspected = await inspectPluginTree(tree, plugin);
      const pluginResult = preparationBuilderResultSchema.parse({
        digest: result.digest,
        config_digest: result.configDigest,
        archive,
        probes,
        candidate: {
          kind: 'plugin',
          source,
          ...inspected,
          identity: { ...inspected.identity, version: tree.version, sha256: hash },
          root: PLUGIN_ROOT,
          runtime: {
            kind: 'docker',
            image: `malm-candidate@${result.digest}`,
            image_id: result.configDigest,
            platform: base.platform,
            agent_installations: base.installations,
            working_directory: '/workspace',
            ...(recorded.length
              ? { cli_recorder: cliRecorderMetadata(base.digest, recorded, recorderScript) }
              : {}),
          },
        },
      });
      completed = true;
      return pluginResult;
    }
    if (!source || !command) {
      throw new Error('A CLI preparation requires its source and command.');
    }
    let identity: { name: string; version?: string; sha256?: string; commit?: string } = {
      name: command,
    };
    if (source.kind === 'git-repository') {
      const hash = (await readFile(join(result.probesDirectory, 'file-0'), 'utf8')).trim();
      if (!/^[a-f0-9]{64}$/u.test(hash)) {
        throw new Error('The offline solve did not retain the Git snapshot identity.');
      }
      identity = { name: command, commit: source.revision, sha256: hash };
    } else if (source.kind === 'npm') {
      const details = npmPackageDetailsSchema.parse(
        parseJson(await readFile(join(result.probesDirectory, 'file-0'), 'utf8')),
      );
      const hash = (await readFile(join(result.probesDirectory, 'file-1'), 'utf8')).split(' ')[0];
      if (
        details.name !== source.package ||
        details.version !== source.version ||
        !hash ||
        !/^[a-f0-9]{64}$/u.test(hash)
      ) {
        throw new Error('The offline solve did not verify the selected npm package identity.');
      }
      identity = { ...details, sha256: hash };
    } else if (source.kind === 'pypi') {
      const details = installedPackageSchema.parse(
        parseJson(await readFile(join(result.probesDirectory, 'file-0'), 'utf8')),
      );
      if (!verifyPythonIdentity(details, source)) {
        throw new Error('The offline solve did not verify the selected Python package identity.');
      }
      identity = details;
    } else if (source.kind === 'go' || source.kind === 'cargo') {
      const report = await readFile(join(result.probesDirectory, 'file-0'), 'utf8');
      const hash = (await readFile(join(result.probesDirectory, 'file-1'), 'utf8')).split(' ')[0];
      const isGo = source.kind === 'go';
      const confirmed = isGo
        ? report.includes(`\tmod\t${source.module}\t${source.version}\t`)
        : Object.keys(rustInstallationSchema.parse(parseJson(report)).installs).some((name) =>
            name.startsWith(`${source.package} ${source.version} (`),
          );
      if (!confirmed || !hash || !/^[a-f0-9]{64}$/u.test(hash)) {
        throw new Error('The offline solve did not verify the selected compiled package identity.');
      }
      identity = {
        name: isGo ? source.package : source.package,
        version: source.version,
        sha256: hash,
      };
    } else if (stagedSha256 !== undefined) {
      const hash = (await readFile(join(result.probesDirectory, 'file-0'), 'utf8')).split(' ')[0];
      if (!hash || !/^[a-f0-9]{64}$/u.test(hash) || hash !== stagedSha256) {
        throw new Error('The offline solve did not install the verified executable bytes.');
      }
      identity = { name: command, sha256: hash };
    }
    const runtime = {
      kind: 'docker' as const,
      image: `malm-candidate@${result.digest}`,
      image_id: result.configDigest,
      platform: base.platform,
      agent_installations: base.installations,
      working_directory: '/workspace',
    };
    const factResult = preparationBuilderResultSchema.parse({
      digest: result.digest,
      config_digest: result.configDigest,
      archive,
      probes,
      candidate:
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
                cli_recorder: cliRecorderMetadata(base.digest, [command], recorderScript),
              },
              command,
              args: [],
              inspection: { kind: 'cli', command },
            },
    });
    completed = true;
    return factResult;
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
