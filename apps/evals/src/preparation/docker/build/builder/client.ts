import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { canonicalJson, toJsonValue, sha256 } from '@malm/contracts';
import type { PreparationOptions } from '../../../prepare.schema.ts';
import { dockerEnvironment } from '../../containers/engine.ts';
import { containerIntentSchema, OwnedContainerError } from '../../containers/containers.schema.ts';
import { optionalFact, unfenced } from '../../containers/journal.ts';
import { readResourceFile, sealResourceFile } from '../../resource-files.ts';
import { preparationSliceName } from '../../scope.ts';
import {
  builderClientFactSchema,
  builderProfileSchema,
  builderSpecSchema,
} from '../builder.schema.ts';
import type { OwnedBuildExecution } from '../builder.schema.ts';
import { readBuilderSpec, sealBuilderSpec } from './files.ts';
import { createDiagnosticRedactor } from '../../../../evidence/utils/diagnostic-redactor.ts';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { assertBuilderV2ImportSettled } from '../images/settle.ts';
import {
  builderClientScopeClosed,
  stopBuilderClientScope,
  builderClientCommand,
} from './client-scope.ts';

const held = () => new OwnedContainerError('OWNED_CONTAINER_HELD');

export const assertOwnedBuilderClientsClosed = async (directory: string): Promise<void> => {
  const profile = await readResourceFile(
    join(directory, 'builder-profile.json'),
    builderProfileSchema,
  );
  for (const phase of ['create', 'inspect', 'build', 'load'] as const) {
    const issued = await optionalFact(
      join(directory, `client-${phase}-issued.json`),
      builderClientFactSchema,
    );
    if (!issued) {
      continue;
    }
    const receipt = await optionalFact(
      join(directory, `client-${phase}-settled.json`),
      builderClientFactSchema,
    );
    if (
      !receipt?.value.settled ||
      issued.value.phase !== phase ||
      issued.value.profile_sha256 !== profile.sha256 ||
      issued.value.unit !==
        `malmbuildx${profile.value.operation_id.replaceAll('-', '')}${phase}.scope` ||
      (phase === 'load' && profile.value.kind === 'rootless-build-v1') ||
      receipt.value.unit !== issued.value.unit ||
      receipt.value.profile_sha256 !== issued.value.profile_sha256 ||
      !(await builderClientScopeClosed(issued.value.unit))
    ) {
      throw held();
    }
  }
};

export const assertOwnedBuilderClientsSettled = async (directory: string): Promise<void> => {
  const intent = await readResourceFile(join(directory, 'intent.json'), containerIntentSchema);
  const profile = await readResourceFile(
    join(directory, 'builder-profile.json'),
    builderProfileSchema,
  );
  const spec = builderSpecSchema.parse(await readBuilderSpec(join(directory, 'builder-spec.json')));
  if (
    profile.value.kind !== intent.value.kind.replaceAll('_', '-') ||
    profile.value.operation_id !== intent.value.operation_id ||
    profile.value.name !== intent.value.name ||
    profile.value.preparation_sha256 !== intent.value.preparation_sha256 ||
    profile.value.resource_sha256 !== intent.value.resource_sha256 ||
    profile.value.native_spec_sha256 !== intent.value.spec_sha256 ||
    profile.value.full_spec_sha256 !== canonicalJson(toJsonValue(spec)).hash ||
    profile.value.image_id !== intent.value.image_id
  ) {
    throw held();
  }
  await assertOwnedBuilderClientsClosed(directory);
  for (const phase of ['create', 'inspect', 'build', 'load'] as const) {
    const issued = await optionalFact(
      join(directory, `client-${phase}-issued.json`),
      builderClientFactSchema,
    );
    if (!issued) {
      continue;
    }
    const receipt = await optionalFact(
      join(directory, `client-${phase}-settled.json`),
      builderClientFactSchema,
    );
    if (
      issued.value.profile_sha256 !== profile.sha256 ||
      issued.value.phase !== phase ||
      issued.value.state !== 'issued' ||
      issued.value.settled ||
      !receipt ||
      (profile.value.kind === 'rootless-build-v1' &&
        (receipt.value.state !== 'acknowledged' || receipt.value.exit_code !== 0)) ||
      !receipt.value.settled ||
      (profile.value.kind !== 'rootless-build-v1' &&
        phase === 'build' &&
        (!issued.value.file_limit_bytes ||
          receipt.value.file_limit_bytes !== issued.value.file_limit_bytes)) ||
      receipt.value.phase !== phase ||
      receipt.value.profile_sha256 !== profile.sha256 ||
      receipt.value.args_sha256 !== issued.value.args_sha256 ||
      receipt.value.unit !== issued.value.unit
    ) {
      throw held();
    }
    if (!(await builderClientScopeClosed(issued.value.unit))) {
      throw held();
    }
  }
  if (profile.value.kind !== 'rootless-build-v1') {
    await assertBuilderV2ImportSettled(directory, profile.sha256);
  }
};

export const runBuilderClient = async (
  preparation: PreparationOptions,
  operation: { directory: string; operation: string },
  profileSha: string,
  configDirectory: string,
  phase: 'create' | 'inspect' | 'build' | 'load',
  args: readonly string[],
  execution: OwnedBuildExecution,
  fileLimit?: number,
) => {
  execution.signal?.throwIfAborted();
  await unfenced(preparation);
  const unit = `malmbuildx${operation.operation.replaceAll('-', '')}${phase}.scope`;
  const basis = {
    schema_version: 1 as const,
    phase,
    ...(fileLimit ? { file_limit_bytes: fileLimit } : {}),
    unit,
    profile_sha256: profileSha,
    args_sha256: canonicalJson(toJsonValue(args)).hash,
    authority: 'may_have_started' as const,
    process: null,
    state: 'issued' as const,
    settled: false,
    exit_code: null,
    stdout_sha256: null,
    stderr_sha256: null,
    observed_at: new Date().toISOString(),
  };
  await sealResourceFile(
    join(operation.directory, `client-${phase}-issued.json`),
    builderClientFactSchema,
    basis,
  );
  execution.signal?.throwIfAborted();
  await unfenced(preparation);
  const child = spawn(
    'systemd-run',
    [
      '--quiet',
      '--scope',
      `--unit=${unit}`,
      `--slice=${preparationSliceName(preparation.owner)}`,
      '--property=Description=Malm-owned-Buildx-client',
      ...builderClientCommand(args, fileLimit),
    ],
    {
      env: {
        ...dockerEnvironment,
        DOCKER_CONFIG: configDirectory,
        BUILDX_CONFIG: join(configDirectory, 'buildx'),
        BUILDX_METADATA_PROVENANCE: 'disabled',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const state = { interrupted: false, closed: false, stop: false, bytes: 0 };
  const stdout: Buffer[] = [],
    stderr: Buffer[] = [];
  const interrupted = Promise.withResolvers<null>();
  const interrupt = () => {
    state.interrupted = true;
    if (!state.stop) {
      state.stop = true;
      void stopBuilderClientScope(unit, preparationSliceName(preparation.owner), () => state.closed)
        .finally(() => {
          interrupted.resolve(null);
        })
        .catch(() => {});
    }
  };
  const maximum = execution.maxBuffer ?? 1024 ** 2;
  const capture = (target: Buffer[]) => (chunk: Buffer) => {
    state.bytes += chunk.length;
    if (state.bytes <= maximum) {
      target.push(chunk);
    } else {
      interrupt();
    }
  };
  child.stdout.on('data', capture(stdout));
  child.stderr.on('data', capture(stderr));
  execution.signal?.addEventListener('abort', interrupt, { once: true });
  if (execution.signal?.aborted) {
    interrupt();
  }
  const closed = new Promise<number | null>((resolve) => {
    child.once('error', () => {
      state.interrupted = true;
    });
    child.once('close', (code) => {
      state.closed = true;
      resolve(code);
    });
  });
  const code = await Promise.race([closed, interrupted.promise]);
  execution.signal?.removeEventListener('abort', interrupt);
  const output = { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
  const redact = createDiagnosticRedactor([]);
  const acknowledged = state.closed && code === 0 && !state.interrupted;
  if (execution.logPath) {
    const log = await open(
      execution.logPath,
      constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const info = await log.stat();
      if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077) {
        throw held();
      }
      const body = Buffer.from(
        redact(output.stdout.toString('utf8') + output.stderr.toString('utf8')),
      );
      await log.writeFile(body.subarray(0, Math.max(0, 65536 - info.size)));
      await log.sync();
    } finally {
      await log.close();
    }
  }
  await sealBuilderSpec(
    join(operation.directory, `client-${phase}-output.json`),
    toJsonValue({
      stdout: redact(output.stdout.toString('utf8')).slice(-16384),
      stderr: redact(output.stderr.toString('utf8')).slice(-16384),
      truncated: state.bytes > 16384,
    }),
  );
  await sealResourceFile(
    join(operation.directory, `client-${phase}-settled.json`),
    builderClientFactSchema,
    {
      ...basis,
      state: acknowledged ? 'acknowledged' : 'client_uncertain',
      settled: state.closed,
      exit_code: code,
      stdout_sha256: sha256(output.stdout),
      stderr_sha256: sha256(output.stderr),
      observed_at: new Date().toISOString(),
    },
  );
  if (!acknowledged) {
    if (state.closed && code !== null && code !== 0 && !state.interrupted) {
      throw new OwnedContainerError('OWNED_CONTAINER_FAILED');
    }
    throw held();
  }
  return output;
};
