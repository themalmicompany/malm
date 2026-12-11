import { constants } from 'node:fs';
import { open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { parseJson } from '@malm/contracts';
import {
  claudeVersion,
  codexVersion,
  opencodeVersion,
  controllerPreparationObservationSchema,
  preparationBuilderRequestSchema,
  preparationBuilderResultSchema,
  runtimeImagesSchema,
} from '@malm/eval-contracts';
import type { EvalConfig, inputReferenceSchema, PreparationOptions } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import {
  ChildPodError,
  preparePreparationPod,
  verifyPreparationBuilder,
} from '../runtime/child-pod.ts';
import { exportTimeout } from '../runtime/child-staging.ts';
import { captureBuilderOutput, exportRuntimeBase } from './builder-archive.ts';
import { requirePluginRequest, requireRequestedCandidate } from './builder-candidate.ts';
import {
  basePath,
  baseTruncatedExit,
  builderBaseCommand,
  builderLocalSourceCommand,
  builderRuntimeCommand,
  requestTruncatedExit,
} from './builder-commands.ts';
import { runBuilderCommand } from './builder-exec.ts';
import { readLocalSource } from './builder-local-source.ts';
import { BUILDER_INTERFACE_KINDS } from './interface-kinds.ts';
import type { baseExportSchema } from './preparation.schema.ts';
import type { controllerExecutionRoot } from './inputs.ts';

// Importers and their test doubles load these through this module.
export {
  readBuilderExport,
  registryCredentials,
  validateBuilderArchive,
} from './builder-archive.ts';

const agentVersions = { codex: codexVersion, claude: claudeVersion, opencode: opencodeVersion };

type RuntimeBase = Awaited<ReturnType<typeof resolveBase>>['base'];
type BaseExport = z.infer<typeof baseExportSchema>;
type LocalSource = Awaited<ReturnType<typeof readLocalSource>>;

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

/** Refuse an interface or source the dedicated builder cannot prepare. */
const requireBuilderRequest = (evalConfig: EvalConfig, source: EvalConfig['source']) => {
  const { interface: target } = evalConfig;
  const remote = target.kind === 'mcp-http';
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
};

const builderRequest = (prepared: {
  evalConfig: EvalConfig;
  source: EvalConfig['source'];
  local: LocalSource | undefined;
  base: RuntimeBase;
  platform: string;
  baseExport: BaseExport;
  resources: PreparationOptions['resources'];
}) => {
  const { evalConfig, source, local, base, platform, baseExport, resources } = prepared;
  const target = evalConfig.interface;
  return preparationBuilderRequestSchema.parse({
    ...(source ? { source } : {}),
    interface: target,
    record_cli: target.kind !== 'mcp-http' && target.kind !== 'mcp-stdio',
    ...(local ? { local_source: { sha256: local.sha256, bytes: local.bytes } } : {}),
    runtime_base: {
      ...baseExport,
      archive: basePath,
      digest: base.image_id,
      platform,
      installations: base.installations,
    },
    disk_bytes: resources.disk_mib * 1024 ** 2,
    timeout_ms: resources.timeout_seconds ? resources.timeout_seconds * 1000 : 20 * 60 * 1000,
  });
};

/** Stream the sealed runtime base, then any uploaded local executable, into the builder. */
const stageBuilderInputs = async (
  config: ExecutionControllerConfig,
  staged: {
    builder: Awaited<ReturnType<typeof verifyPreparationBuilder>>;
    stagedBase: string;
    baseExport: BaseExport;
    local?: LocalSource;
  },
  signal: AbortSignal,
) => {
  const { builder, baseExport, local } = staged;
  const file = await open(
    staged.stagedBase,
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
      {
        pod: builder,
        command: builderBaseCommand(baseExport.bytes),
        input: file.createReadStream({ autoClose: false, signal }),
        timeout: exportTimeout(baseExport.bytes),
        truncated: {
          exit: baseTruncatedExit,
          code: 'PREPARATION_BASE_TRUNCATED',
          subject: 'sealed runtime base',
        },
      },
      signal,
    );
    if (local) {
      await runBuilderCommand(
        config,
        {
          pod: builder,
          command: builderLocalSourceCommand(local.bytes),
          input: Readable.from(local.body),
          timeout: exportTimeout(local.bytes),
          truncated: {
            exit: baseTruncatedExit,
            code: 'PREPARATION_LOCAL_SOURCE_INVALID',
            subject: 'local executable',
          },
        },
        signal,
      );
    }
  } finally {
    await file.close();
  }
};

const runBuilderProducer = async (
  config: ExecutionControllerConfig,
  produced: {
    builder: Awaited<ReturnType<typeof verifyPreparationBuilder>>;
    request: z.infer<typeof preparationBuilderRequestSchema>;
  },
  signal: AbortSignal,
) => {
  const invocation = JSON.stringify(produced.request);
  return preparationBuilderResultSchema.parse(
    parseJson(
      await runBuilderCommand(
        config,
        {
          pod: produced.builder,
          command: builderRuntimeCommand(
            config.CONTROLLER_RUNTIME_SHA256,
            Buffer.byteLength(invocation),
          ),
          input: invocation,
          timeout: produced.request.timeout_ms + 30000,
          truncated: {
            exit: requestTruncatedExit,
            code: 'PREPARATION_REQUEST_TRUNCATED',
            subject: 'builder request',
          },
        },
        signal,
      ),
    ),
  );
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
  const { interface: target } = evalConfig;
  // A remote server has nothing to build, even if its config also names a source.
  const source = target.kind === 'mcp-http' ? undefined : evalConfig.source;
  requireBuilderRequest(evalConfig, source);
  const local = source?.kind === 'local' ? await readLocalSource(input, source) : undefined;
  const { base, platform } = await resolveBase(config, evalConfig.agents);
  const stagedBase = join(directory, 'builder-base.tar.gz');
  try {
    const baseExport = await exportRuntimeBase(
      config,
      { base, platform, archive: stagedBase },
      signal,
    );
    const { resources } = options;
    const request = builderRequest({
      evalConfig,
      source,
      local,
      base,
      platform,
      baseExport,
      resources,
    });
    const coordinator = await preparePreparationPod(
      config,
      {
        unit,
        directory: options.directory,
        cpuMillis: resources.cpu_millis,
        memoryMiB: resources.memory_mib,
      },
      signal,
    );
    const builder = await verifyPreparationBuilder(config, unit);
    await stageBuilderInputs(
      config,
      { builder, stagedBase, baseExport, ...(local ? { local } : {}) },
      signal,
    );
    await verifyPreparationBuilder(config, unit);
    const output = await runBuilderProducer(config, { builder, request }, signal);
    requireRequestedCandidate(
      output,
      { target, source, base, platform, ...(local ? { local } : {}) },
      evalConfig.agents,
    );
    const preparation = await captureBuilderOutput(
      config,
      { unit, directory, options, platform, coordinator, builder, request, output },
      signal,
    );
    return {
      code: 0,
      stdout: JSON.stringify(
        controllerPreparationObservationSchema.parse({ outcome: 'prepared', preparation }),
      ),
      stderr: '',
    };
  } finally {
    await unlink(stagedBase).catch(() => {});
  }
};
