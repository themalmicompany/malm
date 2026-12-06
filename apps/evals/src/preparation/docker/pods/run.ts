import { randomUUID } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { preparationOptionsSchema } from '../../prepare.schema.ts';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { containerExecutionSchema } from '../containers/containers.schema.ts';
import type { ContainerExecution } from '../containers/containers.schema.ts';
import { parseContainerArguments } from '../containers/arguments.ts';
import { inClusterPreparationPodClient } from './client.ts';
import type { PreparationPodClient } from './client.ts';
import {
  PreparationPodError,
  preparationPodCreatedSchema,
  preparationPodIntentSchema,
  preparationPodRemovedSchema,
} from './pods.schema.ts';
import {
  assertPreparationPodEnvironment,
  preparationPodComputeImage,
  preparationPodOwner,
  preparationExecutionPod,
} from './pod-spec.ts';
import {
  adoptPreparationPod,
  recordedPreparationPod,
  stopPreparationPod,
  waitForPreparationPod,
} from './lifecycle.ts';
import {
  allocatePreparationPodOperation,
  readPreparationPodOperation,
  sealPreparationPodFile,
} from './journal.ts';
import { decodePreparationPodLog, preparationPodLogReadLimit } from './helper.ts';

const failed = (detail: string) => new PreparationPodError('PREPARATION_POD_FAILED', detail);

const validateLogPath = async (preparation: PreparationOptions, logPath: string | undefined) => {
  if (
    logPath &&
    (resolve(logPath) !== logPath ||
      !logPath.startsWith(`${preparation.directory}/`) ||
      (await realpath(dirname(logPath))) !== dirname(logPath))
  ) {
    throw new PreparationPodError(
      'PREPARATION_POD_INVALID',
      'The preparation log path is invalid.',
    );
  }
};

const appendLog = async (path: string, bytes: Buffer) => {
  if (!bytes.length) {
    return;
  }
  const file = await open(path, 'a', 0o600);
  try {
    await file.write(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
};

/** Delete the pod this operation created and prove the exact UID absent, at most once. */
const releasePreparationPod = async (
  client: PreparationPodClient,
  preparation: PreparationOptions,
  directory: string,
  exitCode: number | null,
) => {
  const facts = await readPreparationPodOperation(preparation, directory);
  if (facts.removed) {
    return facts.removed.value;
  }
  const created = await recordedPreparationPod(client, directory, facts);
  if (!created) {
    return null;
  }
  const identity = {
    name: facts.intent.value.name,
    namespace: facts.intent.value.namespace,
    uid: created.value.uid,
  };
  if (identity.namespace !== client.namespace) {
    throw new PreparationPodError(
      'PREPARATION_POD_HELD',
      'A recorded preparation pod belongs to another namespace.',
    );
  }
  await stopPreparationPod(client, identity);
  return (
    await sealPreparationPodFile(join(directory, 'removed.json'), preparationPodRemovedSchema, {
      schema_version: 1,
      created_sha256: created.sha256,
      uid: identity.uid,
      exit_code: exitCode,
      pod_absent: true,
      observed_at: new Date().toISOString(),
    })
  ).value;
};

/**
 * Run one owned preparation container as a pod: create it, wait for its result,
 * collect its framed, capped output, delete it and prove that exact UID absent.
 * Abort and every failure path reuse the same delete and proof; an unproven stop
 * is uncertain and never resolves as success.
 *
 * The pod log is the only channel: the helper's terminal frame carries the exit
 * status and is cross-checked with the pod status, and a log without that frame
 * is never read as a result.
 */
export const runOwnedPreparationPod = async (
  input: PreparationOptions,
  args: readonly string[],
  options: ContainerExecution = {},
  dependencies: { client?: () => Promise<PreparationPodClient> } = {},
) => {
  const preparation = preparationOptionsSchema.parse(input),
    execution = containerExecutionSchema.parse(options),
    parsed = parseContainerArguments(args, execution);
  await validateLogPath(preparation, execution.logPath);
  execution.signal?.throwIfAborted();
  // Both refuse before a pod exists: a secret-bearing environment never enters
  // the spec, and the owner comes from the coordinator's downward API.
  assertPreparationPodEnvironment(parsed);
  const owner = preparationPodOwner();
  const client = await (dependencies.client ?? inClusterPreparationPodClient)();
  const create = randomUUID();
  const operationId = randomUUID();
  const pod = preparationExecutionPod({
    preparation,
    namespace: client.namespace,
    owner,
    operation: operationId,
    create,
    maxBuffer: execution.maxBuffer ?? 1024 ** 2,
    computeImage: preparationPodComputeImage(),
    parsed,
  });
  const operation = await allocatePreparationPodOperation(preparation, operationId);
  const intent = await sealPreparationPodFile(
    join(operation.directory, 'intent.json'),
    preparationPodIntentSchema,
    {
      schema_version: 1,
      preparation_sha256: canonicalJson(toJsonValue(preparation)).hash,
      operation_id: operation.operation,
      name: operation.name,
      namespace: client.namespace,
      spec_sha256: canonicalJson(pod).hash,
      create_id: create,
      created_at: new Date().toISOString(),
    },
  );
  let exitCode: number | null = null,
    stdout: Buffer = Buffer.alloc(0),
    stderr: Buffer = Buffer.alloc(0),
    possiblyCreated = false,
    failure: Error | undefined;
  try {
    let created: { uid: string };
    execution.signal?.throwIfAborted();
    try {
      created = await client.create(pod, execution.signal);
    } catch (error) {
      if (
        error instanceof PreparationPodError &&
        (error.code === 'PREPARATION_POD_ACCESS_MISSING' ||
          error.code === 'PREPARATION_POD_INVALID')
      ) {
        throw error;
      }
      possiblyCreated = true;
      const adopted = await adoptPreparationPod(client, intent.value);
      if (!adopted) {
        throw error;
      }
      created = adopted;
    }
    possiblyCreated = true;
    await sealPreparationPodFile(
      join(operation.directory, 'created.json'),
      preparationPodCreatedSchema,
      {
        schema_version: 1,
        intent_sha256: intent.sha256,
        uid: created.uid,
      },
    );
    const terminal = await waitForPreparationPod(
      client,
      { name: operation.name, namespace: client.namespace, uid: created.uid },
      execution.signal,
    );
    exitCode = terminal.exitCode;
    const collected = await client.logs(
      operation.name,
      preparationPodLogReadLimit,
      execution.signal,
    );
    if (collected.truncated) {
      throw failed('The preparation pod log exceeded its readable bound; no candidate was saved.');
    }
    const log = decodePreparationPodLog(collected.bytes);
    if (!log.complete) {
      throw failed(
        'The preparation pod log has no terminal frame; it was rotated or the pod died before its result was recorded.',
      );
    }
    if (log.limited) {
      throw new PreparationPodError(
        'PREPARATION_POD_OUTPUT_EXCEEDED',
        'The preparation run exceeded its output allowance and was stopped; no candidate was saved.',
      );
    }
    if (log.exitCode !== terminal.exitCode) {
      throw new PreparationPodError(
        'PREPARATION_POD_UNCERTAIN',
        'The preparation helper and the pod status disagree about the exit status.',
      );
    }
    stdout = log.stdout;
    stderr = log.stderr;
    if (execution.logPath) {
      await appendLog(execution.logPath, log.stdout);
      await appendLog(execution.logPath, log.stderr);
    }
  } catch (error) {
    failure =
      error instanceof PreparationPodError
        ? error
        : error instanceof Error && error.name === 'AbortError'
          ? failed('The preparation run was interrupted; its pod is stopped before returning.')
          : failed(error instanceof Error ? error.message : 'The preparation run failed.');
  }
  try {
    if (possiblyCreated) {
      await releasePreparationPod(client, preparation, operation.directory, exitCode);
    }
  } catch (error) {
    if (error instanceof PreparationPodError && error.code === 'PREPARATION_POD_HELD') {
      throw new PreparationPodError(
        'PREPARATION_POD_HELD',
        error.message + (failure ? ' Original failure: ' + failure.message : ''),
      );
    }
    throw new PreparationPodError(
      'PREPARATION_POD_UNCERTAIN',
      'The preparation run stopped unproven; retain its pod journal. ' +
        (error instanceof Error ? error.message : 'Cleanup failed.') +
        (failure ? ' Original failure: ' + failure.message : ''),
    );
  }
  if (failure) {
    throw failure;
  }
  if (exitCode !== 0) {
    throw failed(
      `The preparation run exited with status ${String(exitCode)}. No candidate was saved.`,
    );
  }
  return { stdout, stderr };
};
