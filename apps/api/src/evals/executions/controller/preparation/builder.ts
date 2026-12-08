import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { canonicalJson, objectChunkSchema, parseJson, toJsonValue } from '@malm/contracts';
import { errorCode, exitCode } from '@malm/os-compat';
import {
  agentPluginFormats,
  claudeVersion,
  codexVersion,
  opencodeVersion,
  controllerPreparationObservationSchema,
  inputManifestSchema,
  inputReferenceSchema,
  preparationBuilderRequestSchema,
  preparationBuilderResultSchema,
  preparationImageExportSchema,
  preparationLocalSourceBytesLimit,
  preparationLocalSourcePath,
  portablePreparationResultSchema,
  runtimeImagesSchema,
} from '@malm/eval-contracts';
import type { EvalConfig, PluginFormat, PreparationOptions } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerFactSchema } from '../config.schema.ts';
import { controllerChildEnvironment, controllerKubectlArgs } from '../control.ts';
import {
  ChildPodError,
  preparationBuilderJournal,
  preparePreparationPod,
  verifyPreparationBuilder,
} from '../runtime/child-pod.ts';
import { preparationBuilderSchema } from '../runtime/child.schema.ts';
import { runControllerRegistry } from '../runtime/child.ts';
import { exportTimeout } from '../runtime/child-staging.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import {
  builderDiskEvicted,
  builderDiskMessage,
  builderKilledMessage,
  readBuilderPod,
  transferBuilderOutputs,
} from './builder-transfer.ts';
import { BUILDER_INTERFACE_KINDS } from './interface-kinds.ts';
import {
  archiveReceiptSchema,
  baseExportSchema,
  builderRefusalSchema,
  builderTransferInventorySchema,
  validatedImageSchema,
} from './preparation.schema.ts';
import { privatePreparationDirectory, controllerExecutionRoot } from './inputs.ts';

const basePath = '/builder/base.tar.gz';
const requestPath = '/builder/request.json';
const builderOutputDirectory = '/builder/outputs';
/** Exit codes for a builder stream that stopped before its declared byte count. */
const baseTruncatedExit = 124;
const requestTruncatedExit = 123;
const agentVersions = { codex: codexVersion, claude: claudeVersion, opencode: opencodeVersion };

// The sealed builder entry proves its own runtime before running the producer.
const builderManifestPath = '/opt/malm/eval/build-manifest.json';
const builderEntrypoint = '/opt/malm/eval/dist/preparation-builder.js';
// Stable exit code the sealed entry emits when the image lacks the Malm runtime.
const builderRuntimeMissingExit = 125;
/** 128 + SIGKILL: in practice the memory cgroup, though an eviction looks the same. */
const builderKilledExit = 137;
const builderEvictionPollMs = 1000;

/** Name a builder exit 137: a disk eviction when kubelet recorded one, else the memory kill. */
const builderKilledCause = async (
  config: ExecutionControllerConfig,
  pod: { namespace: string; name: string },
  signal: AbortSignal,
) => {
  // Kubelet kills the containers before it records the eviction, so look a few times.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const state = await readBuilderPod(config, pod, signal);
    if (typeof state !== 'string' && builderDiskEvicted(state)) {
      return new ChildPodError('PREPARATION_DISK_EXHAUSTED', builderDiskMessage);
    }
    if (typeof state === 'string' || state.status.phase !== 'Running' || signal.aborted) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, builderEvictionPollMs));
  }
  return new ChildPodError('PREPARATION_OUT_OF_MEMORY', builderKilledMessage);
};

/**
 * The sealed runtime base receiver. `cat` is forked so the shell waits for it:
 * when the exec session's own process reads stdin, kubectl cuts the stream short
 * and still exits 0 (FOUND-324 proof: 50 MB in, 32 KB stored). The exact byte
 * count the registry exported then proves the whole stream arrived.
 */
export const builderBaseCommand = (bytes: number): string[] => [
  '/bin/sh',
  '-c',
  [
    'set -eu',
    'umask 077',
    'set -C',
    `cat > ${basePath}`,
    `actual="$(wc -c < ${basePath})"`,
    `test "$actual" = "$1" || { echo "expected $1 bytes, received $actual" >&2; exit ${String(baseTruncatedExit)}; }`,
  ].join('\n'),
  'base',
  String(bytes),
];

/** The sealed entry the controller execs into the builder: verify the runtime
 * manifest checksum, then run the producer. A missing manifest fails closed
 * with the stable exit code above instead of an ambiguous shell failure. */
export const builderRuntimeCommand = (runtimeSha256: string, requestBytes: number): string[] =>
  builderRuntimeScript({ runtimeSha256, requestBytes });

/**
 * The manifest-check shell script, with the manifest and entrypoint paths
 * parameterized so a test can run it against a temporary directory. Production
 * uses the fixed paths above; a missing manifest exits 125 and a differing
 * checksum exits 126. The request is read by a forked `cat` for the same reason
 * as the base; the producer reads the verified file, not the session's stdin.
 */
export const builderRuntimeScript = ({
  manifestPath = builderManifestPath,
  entrypoint = builderEntrypoint,
  runtimeSha256,
  requestBytes,
}: {
  manifestPath?: string;
  entrypoint?: string;
  runtimeSha256: string;
  requestBytes: number;
}): string[] => [
  '/bin/sh',
  '-c',
  [
    'set -eu',
    `test -r ${manifestPath} || { echo "the preparation builder image lacks the sealed Malm runtime manifest" >&2; exit ${String(builderRuntimeMissingExit)}; }`,
    `actual="$(sha256sum ${manifestPath})"`,
    'test "${actual%% *}" = "$1" || { echo "the preparation builder runtime manifest checksum differs" >&2; exit 126; }',
    `cat > ${requestPath}`,
    `received="$(wc -c < ${requestPath})"`,
    `test "$received" = "$2" || { echo "expected $2 bytes, received $received" >&2; exit ${String(requestTruncatedExit)}; }`,
    `exec node ${entrypoint} < ${requestPath}`,
  ].join('\n'),
  'prepare',
  runtimeSha256,
  String(requestBytes),
];

/** The staged local receiver forks its reader and proves the exact byte count,
 * like the sealed runtime base, so kubectl cutting the stream short is caught. */
export const builderLocalSourceCommand = (bytes: number): string[] => [
  '/bin/sh',
  '-c',
  [
    'set -eu',
    'umask 077',
    'set -C',
    `cat > ${preparationLocalSourcePath}`,
    `actual="$(wc -c < ${preparationLocalSourcePath})"`,
    `test "$actual" = "$1" || { echo "expected $1 bytes, received $actual" >&2; exit ${String(baseTruncatedExit)}; }`,
  ].join('\n'),
  'local-source',
  String(bytes),
];

const localSourceFailure = (message: string) =>
  new ChildPodError('PREPARATION_LOCAL_SOURCE_INVALID', message);

/**
 * Read one uploaded executable from the controller-staged inputs and bind it to
 * the frozen input manifest: a non-symlink regular file inside the inputs
 * directory, within the local source cap, whose bytes hash to the manifest entry.
 * The verified bytes are returned once so the caller streams exactly what it
 * checked.
 */
export const readStagedLocalSource = async (input: {
  inputsDirectory: string;
  path: string;
  manifest: { files: readonly { path: string; bytes: number; sha256: string }[] };
}): Promise<{ sha256: string; bytes: number; body: Buffer }> => {
  const entry = input.manifest.files.find((file) => file.path === input.path);
  if (!entry) {
    throw localSourceFailure(
      `The local executable "${input.path}" is not among the uploaded inputs. Run malm eval setup again so source.path is uploaded.`,
    );
  }
  if (entry.bytes > preparationLocalSourceBytesLimit) {
    throw new ChildPodError(
      'PREPARATION_LOCAL_SOURCE_TOO_LARGE',
      `The local executable "${input.path}" exceeds the ${String(
        preparationLocalSourceBytesLimit / 1024 ** 2,
      )} MiB limit. Build or extract a smaller single Linux executable and retry setup.`,
    );
  }
  if (entry.bytes === 0) {
    throw localSourceFailure(
      `The local executable "${input.path}" is empty. Point source.path at the built Linux binary.`,
    );
  }
  const realInputs = await realpath(input.inputsDirectory);
  const target = join(input.inputsDirectory, input.path);
  const file = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => {
    throw localSourceFailure(
      `The uploaded local executable "${input.path}" cannot be opened as a sealed regular file. Re-run malm eval setup to upload it again.`,
    );
  });
  try {
    const info = await file.stat();
    if (!info.isFile()) {
      throw localSourceFailure(
        `The uploaded local executable "${input.path}" is not a regular file. Re-run malm eval setup to upload the built binary.`,
      );
    }
    if (info.size !== entry.bytes) {
      throw localSourceFailure(
        `The uploaded local executable "${input.path}" differs in size from its sealed input entry. Re-run malm eval setup to upload the current bytes.`,
      );
    }
    const resolved = await realpath(target);
    if (resolved !== join(realInputs, input.path)) {
      throw localSourceFailure(
        `The uploaded local executable "${input.path}" resolves outside the execution inputs. Re-run malm eval setup from the intended directory.`,
      );
    }
    // `realpath` only compares names: a parent symlink could have been swapped
    // between `open` and `realpath`. Require the resolved path to be the same
    // inode the descriptor already opened before reading its bytes.
    const located = await lstat(resolved).catch(() => null);
    if (!located || !located.isFile() || located.dev !== info.dev || located.ino !== info.ino) {
      throw localSourceFailure(
        `The uploaded local executable "${input.path}" changed after it was opened. Re-run malm eval setup to upload the current bytes.`,
      );
    }
    const body = await file.readFile();
    const after = await file.stat();
    if (
      info.ino !== after.ino ||
      info.mtimeMs !== after.mtimeMs ||
      info.ctimeMs !== after.ctimeMs ||
      createHash('sha256').update(body).digest('hex') !== entry.sha256
    ) {
      throw localSourceFailure(
        `The uploaded local executable "${input.path}" no longer matches its sealed input checksum. Re-run malm eval setup to upload the current bytes.`,
      );
    }
    return { sha256: entry.sha256, bytes: entry.bytes, body };
  } finally {
    await file.close();
  }
};

/**
 * Bind the `.manifest.json` fact to the execution's sealed input reference. The
 * input directory can be swapped on disk, so the reference, the exact stored
 * JSON bytes (whose key order is not canonical) and the parsed manifest must
 * all agree before the local executable is installed.
 */
export const bindSealedInputManifest = (input: {
  manifest: z.infer<typeof inputManifestSchema>;
  manifestSource: Record<string, unknown> | null;
  reference: z.infer<typeof inputReferenceSchema>;
  path: string;
  scope: { org_id: string; evaluation_id: string };
}): void => {
  const stored = inputReferenceSchema.safeParse(input.manifestSource?.['reference']);
  const json = input.manifestSource?.['json'];
  let sealed: z.infer<typeof inputManifestSchema> | undefined;
  try {
    if (typeof json === 'string') {
      sealed = inputManifestSchema.parse(parseJson(json));
    }
  } catch {
    sealed = undefined;
  }
  if (
    !stored.success ||
    typeof json !== 'string' ||
    canonicalJson(toJsonValue(stored.data)).hash !==
      canonicalJson(toJsonValue(input.reference)).hash ||
    Buffer.byteLength(json) !== input.reference.bytes ||
    createHash('sha256').update(json).digest('hex') !== input.reference.sha256 ||
    sealed === undefined ||
    canonicalJson(toJsonValue(sealed)).hash !== canonicalJson(toJsonValue(input.manifest)).hash ||
    input.manifest.org_id !== input.scope.org_id ||
    input.manifest.evaluation_id !== input.scope.evaluation_id ||
    input.manifest.revision !== input.reference.revision
  ) {
    throw localSourceFailure(
      `The uploaded local executable "${input.path}" has a sealed manifest that does not match this execution. Run malm eval setup again so source.path is uploaded.`,
    );
  }
};

export const registryCredentials = (config: ExecutionControllerConfig) => ({
  endpoint: config.CONTROLLER_REGISTRY_ENDPOINT,
  ca_file: config.CONTROLLER_REGISTRY_CA_FILE,
  cert_file: config.CONTROLLER_REGISTRY_CERT_FILE,
  key_file: config.CONTROLLER_REGISTRY_KEY_FILE,
});

const readRegistryOutput = async (
  config: ExecutionControllerConfig,
  invocation: object,
  signal: AbortSignal,
) => {
  const result = await runControllerRegistry(config, invocation, signal);
  if (result.code !== 0) {
    throw new Error('Controller could not verify the preparation OCI artifact.');
  }
  return parseJson(result.stdout);
};

/** One tool line names the cause; the builder's own stdout is never retained. */
const builderFailureBytes = 2048;

/** The exit status and a bounded, control-free stderr tail of a failed builder exec. */
const builderFailure = (error: Error & { stderr?: string | undefined }) => {
  const exit = exitCode(error);
  const stderr =
    typeof error.stderr === 'string' ? error.stderr.replace(/\p{Cc}+/gu, ' ').trim() : '';
  return (
    (exit === undefined ? '' : ` (exit ${String(exit)})`) +
    (stderr ? ': ' + stderr.slice(-builderFailureBytes) : '')
  );
};

// The stream error carries no stderr, only a Node code and message; keep both, bounded and control-free.
const streamFailureText = (error: unknown) => {
  const code = errorCode(error) ?? '';
  const message = error instanceof Error ? error.message.replace(/\p{Cc}+/gu, ' ').trim() : '';
  const text = [code, message].filter(Boolean).join(' ').slice(0, builderFailureBytes);
  return text ? ': ' + text : '';
};

/**
 * The builder's own process failure. It keeps the exit status and the bounded,
 * control-free stderr in its message but never carries the raw exec error: Node's
 * own message embeds the unstripped stderr, and it would reach the diagnostic
 * receipt beside the stripped copy.
 */
const builderProcessFailure = (error: Error & { stderr?: string | undefined }) => {
  const failure = new Error(
    'The owned preparation builder command failed.' + builderFailure(error),
  );
  const exit = exitCode(error);
  return exit === undefined ? failure : Object.assign(failure, { code: exit });
};

/** Builder refusals written for the user; any other code or unstructured stderr stays generic. */
const publicBuilderCodes = new Set([
  'PREPARATION_LOCAL_SOURCE_INVALID',
  'PREPARATION_LOCAL_SOURCE_TOO_LARGE',
  'PREPARATION_DOWNLOAD_FAILED',
  'PREPARATION_DOWNLOAD_CHECKSUM_MISMATCH',
  'PREPARATION_DOWNLOAD_INVALID',
]);

/**
 * The builder's structured `{error, message}` line, when its code is a public one.
 * kubectl may append its own trailer after it, so the last line that parses wins;
 * the builder prefixes its message with the code, which the user sees separately.
 */
const publicBuilderFailure = (stderr: string | undefined) => {
  for (const line of (stderr ?? '').trim().split('\n').reverse()) {
    let json: unknown;
    try {
      json = parseJson(line);
    } catch {
      continue;
    }
    const refusal = builderRefusalSchema.safeParse(json);
    if (refusal.success && publicBuilderCodes.has(refusal.data.error)) {
      const prefix = `${refusal.data.error}: `;
      return new ChildPodError(
        refusal.data.error,
        refusal.data.message.startsWith(prefix)
          ? refusal.data.message.slice(prefix.length)
          : refusal.data.message,
      );
    }
  }
  return undefined;
};

export type BuilderStreamGuard = {
  exit: number;
  code: string;
  subject: string;
};

export const runBuilderCommand = (
  config: ExecutionControllerConfig,
  pod: { namespace: string; name: string; uid: string },
  command: string[],
  input: NodeJS.ReadableStream | string,
  timeout: number,
  signal: AbortSignal,
  truncated?: BuilderStreamGuard,
) => {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    // A stdin failure is only the cause when the builder itself exited cleanly:
    // an early exit closes stdin, and that EPIPE must not hide the real failure.
    let streamFailure: { error: unknown } | undefined;
    const recordStreamFailure = (error: unknown) => {
      streamFailure ??= { error };
    };
    const child = execFile(
      config.CONTROLLER_KUBECTL,
      [
        ...controllerKubectlArgs(config),
        '-n',
        pod.namespace,
        'exec',
        '-i',
        'pod/' + pod.name,
        '-c',
        'buildkitd',
        '--',
        '/bin/sh',
        '-c',
        'test "$MALM_RUNTIME_POD_UID" = "$1" || exit 126; shift; exec "$@"',
        'sh',
        pod.uid,
        ...command,
      ],
      {
        env: controllerChildEnvironment(config),
        maxBuffer: 1024 ** 2,
        timeout,
        killSignal: 'SIGKILL',
        signal,
      },
      (execError, stdout, stderr) => {
        if (execError) {
          // The callback form hands stderr over as its own argument, never on the error.
          const error = Object.assign(execError, { stderr });
          const exit = exitCode(error);
          if (exit === builderRuntimeMissingExit) {
            reject(
              new ChildPodError(
                'PREPARATION_BUILDER_RUNTIME_MISSING',
                `The preparation builder image lacks the sealed Malm runtime manifest at ${builderManifestPath}.`,
              ),
            );
          } else if (exit === builderKilledExit) {
            void builderKilledCause(config, pod, signal).then(reject);
          } else if (truncated && exit === truncated.exit) {
            const stderr =
              typeof error.stderr === 'string'
                ? error.stderr
                    .replace(/\p{Cc}+/gu, ' ')
                    .trim()
                    .slice(-builderFailureBytes)
                : '';
            reject(
              new ChildPodError(
                truncated.code,
                `The preparation builder received a truncated ${truncated.subject}` +
                  (stderr ? ': ' + stderr : '') +
                  '.',
              ),
            );
          } else {
            reject(publicBuilderFailure(stderr) ?? builderProcessFailure(error));
          }
        } else if (streamFailure) {
          reject(
            new Error(
              'Could not stream the sealed runtime base to its builder' +
                streamFailureText(streamFailure.error) +
                '.',
              { cause: streamFailure.error },
            ),
          );
        } else {
          resolve(stdout);
        }
      },
    );
    const stdin = child.stdin;
    if (!stdin) {
      child.kill('SIGKILL');
      reject(new Error('The owned preparation builder has no input stream.'));
    } else if (typeof input === 'string') {
      stdin.once('error', recordStreamFailure);
      stdin.end(input);
    } else {
      void pipeline(input, stdin, { signal }).catch(recordStreamFailure);
    }
  });
};

const resolveBase = async (
  config: ExecutionControllerConfig,
  codingAgents: EvalConfig['agents'],
) => {
  const manifest = join(
    config.CONTROLLER_RUNTIME_DIRECTORY,
    'dist/eval-runtime/preparation/runtime/runtime-images.json',
  );
  const catalog = runtimeImagesSchema.parse(parseJson(await readFile(manifest, 'utf8')));
  const installations = codingAgents.map(({ kind: agent }) => `${agent}@${agentVersions[agent]}`);
  const base = catalog.images
    .filter(
      (entry) =>
        entry.kind === 'agent' && installations.every((id) => entry.installations.includes(id)),
    )
    .sort((left, right) => left.installations.length - right.installations.length)[0];
  if (!base) {
    throw new Error('The pinned release has no runtime base for the requested agents.');
  }
  return { base, platform: catalog.platform };
};

/** Whether the builder's candidate is exactly the runtime the controller asked for. */
export const candidateMatchesRequest = (
  output: Pick<z.infer<typeof preparationBuilderResultSchema>, 'candidate' | 'config_digest'>,
  expected: {
    target: EvalConfig['interface'];
    source: EvalConfig['source'];
    base: { image_id: string; installations: readonly string[] };
    platform: string;
    local?: { sha256: string };
  },
) => {
  const { candidate } = output;
  const { target, source, base, platform, local } = expected;
  const sharedMatch =
    candidate.runtime.image_id === output.config_digest &&
    candidate.runtime.platform === platform &&
    canonicalJson(toJsonValue(candidate.runtime.agent_installations)).hash ===
      canonicalJson(toJsonValue(base.installations)).hash;
  if (target.kind === 'mcp-http') {
    return (
      sharedMatch &&
      candidate.kind === 'mcp-http' &&
      candidate.runtime.cli_recorder === undefined &&
      candidate.name === target.server_name &&
      candidate.url === target.url &&
      canonicalJson(toJsonValue(candidate.auth ?? null)).hash ===
        canonicalJson(toJsonValue(target.auth ?? null)).hash
    );
  }
  const sourceMatch =
    source !== undefined &&
    'source' in candidate &&
    canonicalJson(toJsonValue(candidate.source)).hash === canonicalJson(toJsonValue(source)).hash &&
    !(local !== undefined && candidate.identity.sha256 !== local.sha256) &&
    !(source.kind === 'download' && candidate.identity.sha256 !== source.sha256) &&
    !('version' in source && candidate.identity.version !== source.version);
  if (target.kind === 'mcp-stdio') {
    return (
      sharedMatch &&
      sourceMatch &&
      candidate.kind === 'mcp-stdio' &&
      candidate.runtime.cli_recorder === undefined &&
      candidate.name === target.server_name &&
      candidate.command === target.command &&
      canonicalJson(toJsonValue(candidate.args)).hash ===
        canonicalJson(toJsonValue(target.args ?? [])).hash
    );
  }
  if (target.kind === 'plugin') {
    const commands = target.commands ?? [];
    const recorder = candidate.runtime.cli_recorder;
    return (
      sharedMatch &&
      source?.kind === 'npm' &&
      candidate.kind === 'plugin' &&
      candidate.root === '/opt/malm/plugin' &&
      (target.format === undefined || candidate.format === target.format) &&
      candidate.entry === target.entry &&
      canonicalJson(toJsonValue(candidate.source)).hash ===
        canonicalJson(toJsonValue(source)).hash &&
      candidate.identity.version === source.version &&
      candidate.identity.sha256 !== undefined &&
      (commands.length === 0
        ? recorder === undefined
        : recorder?.base_image_id === base.image_id &&
          canonicalJson(toJsonValue(recorder.commands)).hash ===
            canonicalJson(toJsonValue(commands)).hash)
    );
  }
  return (
    sharedMatch &&
    sourceMatch &&
    candidate.kind === 'cli' &&
    candidate.command === target.command &&
    candidate.inspection.command === target.command &&
    candidate.runtime.cli_recorder?.base_image_id === base.image_id &&
    candidate.runtime.cli_recorder.commands.length === 1 &&
    candidate.runtime.cli_recorder.commands[0] === target.command
  );
};

export const requirePluginRequest = (
  source: { kind: string } | undefined,
  agents: { kind: keyof typeof agentPluginFormats }[],
  format: PluginFormat | undefined,
) => {
  if (source?.kind !== 'npm') {
    throw new Error('The dedicated builder loads a plugin only from a pinned npm package.');
  }
  for (const agent of agents) {
    if (format !== undefined && !agentPluginFormats[agent.kind].includes(format)) {
      throw new Error(
        `${agent.kind} cannot natively load ${format} plugins in this evaluator. Select a compatible agent or its native package format; no components were converted or omitted.`,
      );
    }
  }
};

export const runBuilderPreparation = async (
  config: ExecutionControllerConfig,
  input: {
    unit: string;
    directory: string;
    scope: Parameters<typeof controllerExecutionRoot>[0];
    options: PreparationOptions;
    evalConfig: EvalConfig;
    inputManifest: z.infer<typeof inputReferenceSchema>;
  },
  signal: AbortSignal,
) => {
  const { unit, directory, options, evalConfig } = input;
  const { cpu_millis, memory_mib, disk_mib, timeout_seconds } = options.resources;
  const { interface: target } = evalConfig;
  const remote = target.kind === 'mcp-http';
  // A remote server has nothing to build, even if its config also names a source.
  const source = remote ? undefined : evalConfig.source;
  const stdio = target.kind === 'mcp-stdio';
  if (!BUILDER_INTERFACE_KINDS.includes(target.kind)) {
    throw new ChildPodError(
      'PREPARATION_INTERFACE_UNSUPPORTED',
      'This server prepares remote HTTP MCP evals, stdio MCP evals from an npm or Python package, plugins from an npm package, and CLI evals.',
    );
  }
  if (target.kind === 'plugin') {
    requirePluginRequest(source, evalConfig.agents, target.format);
  } else if (
    !remote &&
    (!source ||
      !(stdio ? ['npm', 'pypi'] : ['npm', 'pypi', 'go', 'cargo', 'local', 'download']).includes(
        source.kind,
      ))
  ) {
    throw new Error(
      'The dedicated builder requires a remote HTTP MCP server, a pinned npm plugin, an npm or Python stdio MCP package, a public npm, Python, Go or Rust CLI source, an uploaded local Linux executable or a checksummed HTTPS download.',
    );
  }
  let local: Awaited<ReturnType<typeof readStagedLocalSource>> | undefined;
  if (source?.kind === 'local') {
    const inputsDirectory = join(controllerExecutionRoot(input.scope), 'inputs');
    const manifest = await optionalControllerFact(
      join(inputsDirectory, '.manifest.json'),
      inputManifestSchema,
    );
    if (!manifest) {
      throw localSourceFailure(
        `The uploaded local executable "${source.path}" has no sealed input manifest. Run malm eval setup again.`,
      );
    }
    bindSealedInputManifest({
      manifest,
      manifestSource: await optionalControllerFact(
        join(inputsDirectory, '.manifest-source.json'),
        controllerFactSchema,
      ),
      reference: input.inputManifest,
      path: source.path,
      scope: input.scope,
    });
    local = await readStagedLocalSource({
      inputsDirectory,
      path: source.path,
      manifest,
    });
  }
  const builderDiskBytes = (disk_mib === 1 ? 0.5 : Math.ceil(disk_mib / 2)) * 1024 ** 2;
  const { base, platform } = await resolveBase(config, evalConfig.agents);
  const stagedBase = join(directory, 'builder-base.tar.gz');
  try {
    const baseExport = baseExportSchema.parse(
      await readRegistryOutput(
        config,
        {
          operation: 'export_runtime_base',
          digest: base.image_id,
          platform,
          archive: stagedBase,
          limit_bytes: Math.min(
            base.unpacked_bytes + 2 * 1024 ** 2,
            Math.floor(builderDiskBytes / 3),
          ),
          ...registryCredentials(config),
        },
        signal,
      ),
    );
    // The executable is staged at /builder/local-source and again in the build
    // context, so reserve both copies from the builder disk allowance.
    const diskBytes = builderDiskBytes - baseExport.bytes - 2 * (local?.bytes ?? 0);
    if (local !== undefined && diskBytes <= 0) {
      throw new ChildPodError(
        'PREPARATION_LOCAL_SOURCE_TOO_LARGE',
        'The local executable leaves no room in the preparation disk budget. Increase disk_mib or supply a smaller Linux executable, then retry setup.',
      );
    }
    const request = preparationBuilderRequestSchema.parse({
      ...(source ? { source } : {}),
      interface: target,
      record_cli: !remote && !stdio,
      ...(local ? { local_source: { sha256: local.sha256, bytes: local.bytes } } : {}),
      runtime_base: {
        ...baseExport,
        archive: basePath,
        digest: base.image_id,
        platform,
        installations: base.installations,
      },
      disk_bytes: diskBytes,
      timeout_ms: timeout_seconds ? timeout_seconds * 1000 : 20 * 60 * 1000,
    });
    const coordinator = await preparePreparationPod(
      config,
      {
        unit,
        directory: options.directory,
        diskMiB: disk_mib,
        cpuMillis: cpu_millis,
        memoryMiB: memory_mib,
      },
      signal,
    );
    const builder = await verifyPreparationBuilder(config, unit);
    const file = await open(
      stagedBase,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (
        !info.isFile() ||
        info.uid !== 0 ||
        (info.mode & 0o777) !== 0o400 ||
        info.size !== baseExport.bytes
      ) {
        throw new Error('The staged runtime base is not sealed.');
      }
      await runBuilderCommand(
        config,
        builder,
        builderBaseCommand(baseExport.bytes),
        file.createReadStream({ autoClose: false, signal }),
        exportTimeout(baseExport.bytes),
        signal,
        {
          exit: baseTruncatedExit,
          code: 'PREPARATION_BASE_TRUNCATED',
          subject: 'sealed runtime base',
        },
      );
      if (local) {
        await runBuilderCommand(
          config,
          builder,
          builderLocalSourceCommand(local.bytes),
          Readable.from(local.body),
          exportTimeout(local.bytes),
          signal,
          {
            exit: baseTruncatedExit,
            code: 'PREPARATION_LOCAL_SOURCE_INVALID',
            subject: 'local executable',
          },
        );
      }
    } finally {
      await file.close();
    }
    await verifyPreparationBuilder(config, unit);
    const invocation = JSON.stringify(request);
    const output = preparationBuilderResultSchema.parse(
      parseJson(
        await runBuilderCommand(
          config,
          builder,
          builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, Buffer.byteLength(invocation)),
          invocation,
          request.timeout_ms + 30000,
          signal,
          {
            exit: requestTruncatedExit,
            code: 'PREPARATION_REQUEST_TRUNCATED',
            subject: 'builder request',
          },
        ),
      ),
    );
    if (
      !candidateMatchesRequest(output, {
        target,
        source,
        base,
        platform,
        ...(local ? { local } : {}),
      })
    ) {
      throw new Error('Preparation builder candidate differs from the requested runtime.');
    }
    if (output.candidate.kind === 'plugin') {
      // The format may have been detected from the package, so it is checked once it is known.
      requirePluginRequest(source, evalConfig.agents, output.candidate.format);
    }
    const inventory = builderTransferInventorySchema.parse({
      archive: output.archive,
      evidence: output.probes,
    });
    const exports = join(options.directory, '.oci-exports');
    await privatePreparationDirectory(exports);
    const destination = join(exports, 'image-builder');
    await verifyPreparationBuilder(config, unit);
    await transferBuilderOutputs(
      config,
      { ...builder, directory: builderOutputDirectory },
      inventory,
      destination,
      request.disk_bytes,
      signal,
    );
    await verifyPreparationBuilder(config, unit);
    const imageExport = preparationImageExportSchema.parse({
      protocol: 'preparation_image_export_v1',
      owner: options.owner,
      candidate_sha256: canonicalJson(toJsonValue(output.candidate)).hash,
      archive: join(destination, 'image.tar'),
      archive_sha256: output.archive.sha256,
      archive_bytes: output.archive.bytes,
      digest: output.digest,
      image_id: output.config_digest,
      platform,
    });
    const preparation = portablePreparationResultSchema.parse({
      candidate: output.candidate,
      image_export: imageExport,
      stopped: {
        kind: 'pod',
        schema_version: 1,
        preparation_sha256: canonicalJson(toJsonValue(options)).hash,
        exit_code: 0,
      },
    });
    await saveControllerFact(
      join(directory, 'builder-export.json'),
      archiveReceiptSchema.parse({
        coordinator_uid: coordinator.uid,
        builder_uid: builder.uid,
        preparation,
        inventory,
      }),
    );
    return {
      code: 0,
      stdout: JSON.stringify(
        controllerPreparationObservationSchema.parse({
          outcome: 'prepared',
          preparation,
        }),
      ),
      stderr: '',
    };
  } finally {
    await unlink(stagedBase).catch(() => {});
  }
};

export const readBuilderExport = (directory: string) =>
  optionalControllerFact(join(directory, 'builder-export.json'), archiveReceiptSchema);

export const validateBuilderArchive = async (
  config: ExecutionControllerConfig,
  unit: string,
  directory: string,
  coordinatorUid: string,
  preparation: z.infer<typeof portablePreparationResultSchema>,
  signal: AbortSignal,
) => {
  const receipt = await readBuilderExport(directory);
  const builder = await optionalControllerFact(
    join(preparationBuilderJournal(config, unit), 'builder.json'),
    preparationBuilderSchema,
  );
  if (
    receipt?.coordinator_uid !== coordinatorUid ||
    !builder ||
    builder.uid !== receipt.builder_uid ||
    canonicalJson(toJsonValue(receipt.preparation)).hash !==
      canonicalJson(toJsonValue(preparation)).hash
  ) {
    throw new Error(
      'Preparation archive receipt differs from the controller-captured builder output.',
    );
  }
  const validated = validatedImageSchema.parse(
    await readRegistryOutput(
      config,
      {
        operation: 'validate_candidate',
        image_export: preparation.image_export,
        working_directory: preparation.candidate.runtime.working_directory,
      },
      signal,
    ),
  );
  if (validated.config_digest !== preparation.image_export.image_id) {
    throw new Error('Preparation image config differs from the owned builder output.');
  }
  for (const evidence of receipt.inventory.evidence) {
    const file = await open(
      join(dirname(preparation.image_export.archive), 'probes', basename(evidence.path)),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await file.stat();
      if (
        !before.isFile() ||
        before.uid !== 0 ||
        before.nlink !== 1 ||
        (before.mode & 0o777) !== 0o400 ||
        before.size !== evidence.bytes
      ) {
        throw new Error('Preparation probe evidence no longer matches its sealed receipt.');
      }
      const digest = createHash('sha256');
      let bytes = 0;
      for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
        const body = objectChunkSchema.parse(chunk);
        bytes += body.byteLength;
        if (bytes > evidence.bytes) {
          throw new Error('Preparation probe evidence exceeded its recorded byte count.');
        }
        digest.update(body);
      }
      const after = await file.stat();
      if (
        bytes !== evidence.bytes ||
        digest.digest('hex') !== evidence.sha256 ||
        after.ctimeMs !== before.ctimeMs ||
        after.mtimeMs !== before.mtimeMs
      ) {
        throw new Error('Preparation probe evidence differs from its sealed receipt.');
      }
    } finally {
      await file.close();
    }
  }
};
