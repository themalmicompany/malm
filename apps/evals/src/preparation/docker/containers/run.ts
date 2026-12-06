import { spawn } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { preparationOptionsSchema } from '../../prepare.schema.ts';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { observePreparationSlice } from '../resources.ts';
import { parseContainerArguments, containerSpecification } from './arguments.ts';
import {
  engineJson,
  assertSupportedEngine,
  readImage,
  readContainer,
  engineCreate,
  dockerArguments,
  dockerEnvironment,
} from './engine.ts';
import {
  allocateContainerOperation,
  unfenced,
  sealContainerFact,
  readOperation,
} from './journal.ts';
import { processIdentity } from '../../../runtime/linux-process.ts';
import {
  observeContainerProcess,
  validateOwnedContainer,
  stopOwnedContainerOperation,
} from './lifecycle.ts';
import {
  containerExecutionSchema,
  containerIntentSchema,
  containerIssuedSchema,
  containerCreatedSchema,
  containerRunningSchema,
  containerAuthorizedSchema,
  containerConflictSchema,
  OwnedContainerError,
  containerAttachmentStateSchema,
  containerEngineInfoSchema,
} from './containers.schema.ts';
import type { ContainerExecution } from './containers.schema.ts';

export const runOwnedPreparationContainer = async (
  input: PreparationOptions,
  args: readonly string[],
  options: ContainerExecution = {},
) => {
  const preparation = preparationOptionsSchema.parse(input),
    execution = containerExecutionSchema.parse(options);
  const parsed = parseContainerArguments(args, execution);
  execution.signal?.throwIfAborted();
  if (
    execution.logPath &&
    (resolve(execution.logPath) !== execution.logPath ||
      !execution.logPath.startsWith(`${preparation.directory}/`) ||
      (await realpath(dirname(execution.logPath))) !== dirname(execution.logPath))
  ) {
    throw new OwnedContainerError('OWNED_CONTAINER_INVALID');
  }
  const resource = await observePreparationSlice(preparation);
  await assertSupportedEngine();
  await engineJson('GET', '/v1.56/info', null, containerEngineInfoSchema);
  const image = await readImage(parsed.image);
  await containerSpecification(
    preparation,
    'pending',
    '00000000-0000-4000-8000-000000000000',
    parsed,
    image,
  );
  const operation = await allocateContainerOperation(preparation);
  const { spec, environment } = await containerSpecification(
    preparation,
    operation.name,
    operation.operation,
    parsed,
    image,
  );
  const intent = await sealContainerFact(
    join(operation.directory, 'intent.json'),
    containerIntentSchema,
    {
      schema_version: 1,
      protocol: 'owned_container_remove_v1',
      kind: 'probe_v1',
      engine_version: '29.9.2',
      engine_commit: '0367cbe',
      engine_api: '1.56',
      operation_id: operation.operation,
      name: operation.name,
      preparation_sha256: canonicalJson(toJsonValue(preparation)).hash,
      args_sha256: canonicalJson(toJsonValue(args)).hash,
      environment_sha256: canonicalJson(toJsonValue(environment)).hash,
      spec_sha256: canonicalJson(spec).hash,
      image_id: image.Id,
      controller: await processIdentity(),
      resource_sha256: resource.active_sha256,
      cgroup_parent: resource.active.unit,
      cgroup: resource.active.cgroup,
      created_at: new Date().toISOString(),
    },
  );
  let creationIssued = false;
  let child: ReturnType<typeof spawn> | undefined;
  const lifecycle = containerAttachmentStateSchema.parse({
    failure: '',
    exited: false,
    closed: false,
    code: null,
  });
  const stdout: Buffer[] = [],
    stderr: Buffer[] = [];
  let bytes = 0;
  const maximum = execution.maxBuffer ?? 1024 ** 2;
  let wake: () => void = () => {};
  const interrupted = new Promise<void>((done) => {
    wake = done;
  });
  const abort = () => {
    lifecycle.failure ||= 'aborted';
    wake();
  };
  execution.signal?.addEventListener('abort', abort, { once: true });
  const allowed = () => !lifecycle.failure && !execution.signal?.aborted;
  try {
    await unfenced(preparation);
    try {
      await readContainer(operation.name);
      await sealContainerFact(join(operation.directory, 'conflict.json'), containerConflictSchema, {
        schema_version: 1,
        intent_sha256: intent.sha256,
        reason: 'NAME_CONFLICT',
      });
      throw new OwnedContainerError('OWNED_CONTAINER_HELD');
    } catch (error) {
      if (!(error instanceof OwnedContainerError) || error.status !== 404) {
        throw error;
      }
    }
    await sealContainerFact(
      join(operation.directory, 'create-issued.json'),
      containerIssuedSchema,
      { schema_version: 1, intent_sha256: intent.sha256, requested_at: new Date().toISOString() },
    );
    await unfenced(preparation);
    if (!allowed()) {
      throw new OwnedContainerError('OWNED_CONTAINER_FAILED');
    }
    creationIssued = true;
    let created;
    try {
      created = await engineCreate(operation.name, spec);
    } catch (error) {
      if (error instanceof OwnedContainerError && error.status === 409) {
        await sealContainerFact(
          join(operation.directory, 'conflict.json'),
          containerConflictSchema,
          { schema_version: 1, intent_sha256: intent.sha256, reason: 'NAME_CONFLICT' },
        );
      }
      throw error;
    }
    const checked = await validateOwnedContainer(preparation, operation.directory);
    if (checked.container.Id !== created.Id || checked.container.State.Status !== 'created') {
      throw new OwnedContainerError('OWNED_CONTAINER_HELD');
    }
    const identity = await sealContainerFact(
      join(operation.directory, 'created.json'),
      containerCreatedSchema,
      {
        schema_version: 1,
        intent_sha256: intent.sha256,
        container_id: created.Id,
        spec_sha256: intent.value.spec_sha256,
      },
    );
    await unfenced(preparation);
    if (!allowed()) {
      throw new OwnedContainerError('OWNED_CONTAINER_FAILED');
    }
    const authorization = await sealContainerFact(
      join(operation.directory, 'authorized.json'),
      containerAuthorizedSchema,
      {
        schema_version: 1,
        created_sha256: identity.sha256,
        authority: 'may_have_started',
        authorized_at: new Date().toISOString(),
      },
    );
    const reread = await readOperation(preparation, operation.directory);
    if (reread.authorized?.sha256 !== authorization.sha256 || reread.removed) {
      throw new OwnedContainerError('OWNED_CONTAINER_HELD');
    }
    await unfenced(preparation);
    if (!allowed()) {
      throw new OwnedContainerError('OWNED_CONTAINER_FAILED');
    }
    child = spawn('docker', dockerArguments(['start', '--attach', created.Id]), {
      env: dockerEnvironment,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const active = child;
    const capture = (target: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= maximum) {
        target.push(chunk);
      } else {
        lifecycle.failure ||= 'output_limit';
        wake();
      }
    };
    active.stdout?.on('data', capture(stdout));
    active.stderr?.on('data', capture(stderr));
    const ended = new Promise<void>((done) => {
      active.once('error', () => {
        lifecycle.failure ||= 'spawn_failed';
        lifecycle.exited = true;
        wake();
      });
      active.once('exit', (value) => {
        lifecycle.code = value;
        lifecycle.exited = true;
      });
      active.once('close', () => {
        lifecycle.closed = true;
        done();
      });
    });
    const deadline = Date.now() + 5000;
    while (allowed() && !lifecycle.exited && Date.now() < deadline) {
      const snapshot = await validateOwnedContainer(preparation, operation.directory);
      if (snapshot.container.State.Running) {
        try {
          const observed = await observeContainerProcess(preparation, snapshot.container);
          await sealContainerFact(
            join(operation.directory, 'running.json'),
            containerRunningSchema,
            {
              schema_version: 1,
              created_sha256: identity.sha256,
              ...observed,
            },
          );
        } catch (error) {
          const latest = (await validateOwnedContainer(preparation, operation.directory)).container;
          if (latest.State.Running || latest.State.Pid !== 0 || latest.State.Status !== 'exited') {
            throw error;
          }
        }
        break;
      }
      if (snapshot.container.State.Status === 'exited') {
        break;
      }
      await delay(25);
    }
    if (!lifecycle.failure) {
      await Promise.race([ended, interrupted]);
    }
    const removed = await stopOwnedContainerOperation(
      preparation,
      operation.directory,
      execution.logPath,
      lifecycle.closed,
    );
    await Promise.race([ended, delay(1000)]);
    if (lifecycle.failure || lifecycle.code !== 0 || !lifecycle.closed || removed.exit_code !== 0) {
      throw new OwnedContainerError('OWNED_CONTAINER_FAILED');
    }
    return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
  } catch (error) {
    if (creationIssued) {
      await stopOwnedContainerOperation(preparation, operation.directory, execution.logPath).catch(
        () => {
          throw new OwnedContainerError('OWNED_CONTAINER_HELD', null, true);
        },
      );
    }
    if (error instanceof OwnedContainerError) {
      throw error;
    }
    throw new OwnedContainerError('OWNED_CONTAINER_FAILED');
  } finally {
    execution.signal?.removeEventListener('abort', abort);
    if (child && !lifecycle.closed) {
      child.kill('SIGKILL');
    }
  }
};
