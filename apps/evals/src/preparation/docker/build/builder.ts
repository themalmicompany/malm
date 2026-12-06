import { closeBuilderScratch } from './scratch/stop.ts';
import { mkdir, rmdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { preparationOptionsSchema } from '../../prepare.schema.ts';
import { observePreparationSlice } from '../resources.ts';
import {
  allocateContainerOperation,
  optionalFact,
  unfenced,
  verifyPreparationOwner,
} from '../containers/journal.ts';
import { containerIssuedSchema, OwnedContainerError } from '../containers/containers.schema.ts';
import { stopOwnedContainerOperation } from '../containers/lifecycle.ts';
import { parseOwnedBuildArguments, rewriteOwnedBuildRecipe } from './builder-command.ts';
import { ownedBuildExecutionSchema } from './builder.schema.ts';
import type { OwnedBuildExecution } from './builder.schema.ts';
import { createOwnedBuilder } from './builder/start.ts';
import { runBuilderClient, assertOwnedBuilderClientsSettled } from './builder/client.ts';
import { proveBuilderDaemon } from './builder/ready.ts';
import { preparationBuildBytes, validateBuildLog, sealBuilderSpec } from './builder/files.ts';
import { validateOwnedBuildArchive } from './builder/output.ts';
import { loadOwnedBuildArchive } from './builder/load.ts';
import { builderSpecification } from './builder/profile.ts';
import { readBuilderSecurityProfile } from '../../../runtime/container-security.ts';

export const runOwnedPreparationBuild = async (
  input: PreparationOptions,
  args: readonly string[],
  options: OwnedBuildExecution = {},
) => {
  const preparation = preparationOptionsSchema.parse(input),
    execution = ownedBuildExecutionSchema.parse(options);
  await readBuilderSecurityProfile();
  execution.signal?.throwIfAborted();
  await verifyPreparationOwner(preparation);
  await unfenced(preparation);
  const resource = await observePreparationSlice(preparation);
  if (
    !(await readFile('/proc/self/cgroup', 'utf8'))
      .trim()
      .startsWith(`0::${resource.active.cgroup}/`)
  ) {
    throw new Error('Owned builder must run within its preparation slice.');
  }
  await validateBuildLog(preparation, execution.logPath);
  const parsed = parseOwnedBuildArguments(args);
  const lock = join(preparation.directory, '.builder-active');
  await mkdir(lock, { mode: 0o700 });
  let operation: Awaited<ReturnType<typeof allocateContainerOperation>> | null = null;
  let allocating = false;
  let provenRemoved = false;
  try {
    const build = await rewriteOwnedBuildRecipe(preparation, parsed, execution.signal);
    const preflightScratch =
      preparation.resources.disk_mib * 1024 ** 2 -
      (await preparationBuildBytes(preparation)) -
      64 * 1024 ** 2;
    await builderSpecification(
      preparation,
      { operation: '00000000-0000-4000-8000-000000000000', name: 'preflight' },
      Math.floor((preflightScratch * 3) / 4),
    );
    allocating = true;
    operation = await allocateContainerOperation(preparation);
    const workspace = join(preparation.directory, `.builder-${operation.operation}`);
    await mkdir(workspace, { mode: 0o700 });
    const config = join(workspace, 'docker-config');
    await mkdir(config, { mode: 0o700 });
    const dockerfile = join(workspace, 'Dockerfile');
    await writeFile(dockerfile, build.recipe, { mode: 0o400, flag: 'wx' });
    const scratch =
      preparation.resources.disk_mib * 1024 ** 2 -
      (await preparationBuildBytes(preparation)) -
      64 * 1024 ** 2;
    // Native snapshots retain unpacked layers; the remaining quarter bounds the exported archive.
    const archiveLimit = Math.floor(scratch / 4);
    const created = await createOwnedBuilder(
      preparation,
      operation,
      args,
      build,
      scratch - archiveLimit,
      execution.signal,
    );
    await proveBuilderDaemon(
      preparation,
      operation.directory,
      created.profile.sha256,
      execution.signal,
    );
    const name = `malmbuilder${operation.operation.replaceAll('-', '')}`;
    await runBuilderClient(
      preparation,
      operation,
      created.profile.sha256,
      config,
      'create',
      [
        'buildx',
        'create',
        '--name',
        name,
        '--driver',
        'remote',
        '--driver-opt',
        'default-load=false',
        `docker-container://${operation.name}`,
      ],
      execution,
    );
    await runBuilderClient(
      preparation,
      operation,
      created.profile.sha256,
      config,
      'inspect',
      ['buildx', 'inspect', '--bootstrap', name],
      execution,
    );
    const command = [
      'buildx',
      'build',
      '--builder',
      name,
      '--network=default',
      '--provenance=false',
      '--platform',
      parsed.platform,
      '--output',
      `type=oci,compression=gzip,force-compression=true,dest=${join(operation.directory, 'build-output.oci.tar')}`,
      '--metadata-file',
      join(operation.directory, 'build-output.metadata.json'),
      '--file',
      dockerfile,
    ];
    if (parsed.tag) {
      command.push('--tag', parsed.tag);
    }
    for (const [key, value] of parsed.buildArgs) {
      command.push('--build-arg', `${key}=${value}`);
    }
    for (const context of build.contexts) {
      command.push(
        '--build-context',
        `${context.name}=oci-layout://${context.directory}@${context.digest}`,
      );
    }
    command.push(parsed.context);
    await runBuilderClient(
      preparation,
      operation,
      created.profile.sha256,
      config,
      'build',
      command,
      execution,
      archiveLimit,
    );
    await validateOwnedBuildArchive(
      preparation,
      operation.directory,
      created.profile.sha256,
      parsed.platform,
      parsed.tag,
      archiveLimit,
    );
    await stopOwnedContainerOperation(preparation, operation.directory, execution.logPath, true);
    await closeBuilderScratch(preparation, operation.directory);
    const output = await loadOwnedBuildArchive(
      preparation,
      operation,
      created.profile.sha256,
      config,
      execution,
    );
    await assertOwnedBuilderClientsSettled(operation.directory);
    provenRemoved = true;
    return output;
  } catch (error) {
    if (!operation) {
      provenRemoved = !allocating;
      throw error;
    }
    if (error instanceof OwnedContainerError) {
      await sealBuilderSpec(join(operation.directory, 'builder-failure.json'), {
        code: error.code,
        status: error.status,
        uncertain: error.uncertain,
      });
    }
    const issued = await optionalFact(
      join(operation.directory, 'create-issued.json'),
      containerIssuedSchema,
    );
    if (issued) {
      try {
        await stopOwnedContainerOperation(preparation, operation.directory, execution.logPath);
        await assertOwnedBuilderClientsSettled(operation.directory);
        await closeBuilderScratch(preparation, operation.directory);
        provenRemoved = true;
      } catch {
        throw new OwnedContainerError('OWNED_CONTAINER_HELD', null, true);
      }
    } else {
      await closeBuilderScratch(preparation, operation.directory);
      provenRemoved = true;
    }
    throw error;
  } finally {
    if (provenRemoved) {
      await rmdir(lock);
    }
  }
};
