import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { PreparationOptions } from '../../prepare.schema.ts';
import type { z } from 'zod';
import { errorCode } from '@malm/os-compat';
import { inClusterPreparationPodClient } from './client.ts';
import type { PreparationPodClient } from './client.ts';
import {
  PreparationPodError,
  preparationPodCreatedSchema,
  preparationPodRemovedSchema,
} from './pods.schema.ts';
import type { preparationPodIntentSchema } from './pods.schema.ts';
import { readPreparationPodOperation, sealPreparationPodFile, podsDirectory } from './journal.ts';

/** A waiting container in one of these states never starts; the run has failed. */
const fatalWaitingReasons = new Set([
  'CreateContainerConfigError',
  'CreateContainerError',
  'ErrImagePull',
  'ImagePullBackOff',
  'InvalidImageName',
  'RunContainerError',
]);

/** Report the Kubernetes reason instead of folding every start failure together. */
const startupFailure = (reason: string, message?: string) => {
  const suffix = message ? `: ${message}` : '';
  switch (reason) {
    case 'CreateContainerConfigError':
    case 'CreateContainerError':
      return `The preparation pod could not be configured (${reason})${suffix}. No candidate was saved.`;
    case 'ErrImagePull':
    case 'ImagePullBackOff':
    case 'InvalidImageName':
      return `The preparation image could not be pulled (${reason})${suffix}. No candidate was saved.`;
    default:
      return `The preparation container could not start (${reason})${suffix}. No candidate was saved.`;
  }
};

/** Any init failure keeps its Kubernetes reason, such as OOMKilled. */
const initFailure = (terminated: {
  exitCode: number;
  reason?: string | undefined;
  message?: string | undefined;
}) => {
  const reason = terminated.reason ?? `exit code ${String(terminated.exitCode)}`;
  const suffix = terminated.message ? `: ${terminated.message}` : '';
  return new PreparationPodError(
    'PREPARATION_POD_FAILED',
    `The preparation init container failed (${reason})${suffix}. No candidate was saved.`,
  );
};

export type PreparationPodIdentity = { name: string; namespace: string; uid: string };

const held = (detail: string) => new PreparationPodError('PREPARATION_POD_HELD', detail);

const uncertain = (detail: string) => new PreparationPodError('PREPARATION_POD_UNCERTAIN', detail);

/** A transient API failure during cleanup is retried; a refused or held stop is not. */
const cleanupAttempts = 3;

const retryCleanup = async <T>(operation: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (
        attempt >= cleanupAttempts ||
        !(error instanceof PreparationPodError) ||
        error.code !== 'PREPARATION_POD_UNCERTAIN'
      ) {
        throw error;
      }
      await delay(250 * attempt);
    }
  }
};

/**
 * The pod must carry this preparation's create fence. A pod with the same name but
 * another create identity is never adopted and never treated as this operation.
 */
export const adoptPreparationPod = async (
  client: PreparationPodClient,
  intent: z.infer<typeof preparationPodIntentSchema>,
) => {
  const observed = await client.read(intent.name);
  if (!observed) {
    return null;
  }
  if (
    observed.metadata.namespace !== intent.namespace ||
    observed.metadata.annotations['malm.io/preparation-create'] !== intent.create_id ||
    observed.metadata.annotations['malm.io/preparation-owner'] !== intent.preparation_sha256 ||
    observed.metadata.labels['malm.io/preparation-intent'] !== intent.operation_id
  ) {
    throw held('A pod with this operation name belongs to another preparation run.');
  }
  return { uid: observed.metadata.uid };
};

export const waitForPreparationPod = async (
  client: PreparationPodClient,
  identity: PreparationPodIdentity,
  signal: AbortSignal | undefined,
) => {
  for (;;) {
    signal?.throwIfAborted();
    const observed = await client.read(identity.name);
    if (!observed) {
      throw uncertain('The preparation pod disappeared before its result was observed.');
    }
    if (observed.metadata.uid !== identity.uid) {
      throw held('The preparation pod was replaced by a pod with another UID.');
    }
    if (observed.metadata.deletionTimestamp) {
      throw uncertain('The preparation pod was deleted before its result was observed.');
    }
    const init = observed.status?.initContainerStatuses?.[0],
      initTerminated = init?.state?.terminated;
    if (initTerminated && initTerminated.exitCode !== 0) {
      throw initFailure(initTerminated);
    }
    const initWaiting = init?.state?.waiting;
    if (initWaiting?.reason && fatalWaitingReasons.has(initWaiting.reason)) {
      throw new PreparationPodError(
        'PREPARATION_POD_FAILED',
        startupFailure(initWaiting.reason, initWaiting.message),
      );
    }
    const container = observed.status?.containerStatuses?.[0],
      terminated = container?.state?.terminated;
    if (terminated) {
      return { exitCode: terminated.exitCode };
    }
    const waiting = container?.state?.waiting;
    if (waiting?.reason && fatalWaitingReasons.has(waiting.reason)) {
      throw new PreparationPodError(
        'PREPARATION_POD_FAILED',
        startupFailure(waiting.reason, waiting.message),
      );
    }
    if (observed.status?.phase === 'Failed' || observed.status?.phase === 'Succeeded') {
      throw new PreparationPodError(
        'PREPARATION_POD_FAILED',
        'The preparation pod ended without a recorded exit status.',
      );
    }
    signal?.throwIfAborted();
    await delay(250);
  }
};

/**
 * Prove the exact pod is gone. A same-name pod with another UID is a different
 * object, so it never counts as this operation's stop, even when the name matches.
 * A delete is retried only for a transient API failure, a bounded number of times.
 */
export const provePreparationPodAbsent = async (
  client: PreparationPodClient,
  identity: Pick<PreparationPodIdentity, 'name' | 'uid'>,
  options: { timeoutMilliseconds?: number; intervalMilliseconds?: number } = {},
) => {
  const deadline = Date.now() + (options.timeoutMilliseconds ?? 90000);
  for (;;) {
    const observed = await client.read(identity.name);
    if (!observed) {
      return;
    }
    if (observed.metadata.uid !== identity.uid) {
      throw held('A pod with this name has another UID; this stop is unproven.');
    }
    if (!observed.metadata.deletionTimestamp) {
      await retryCleanup(() => client.delete(identity.name, identity.uid));
    }
    if (Date.now() >= deadline) {
      throw uncertain('The preparation pod deletion remains unconfirmed.');
    }
    await delay(options.intervalMilliseconds ?? 250);
  }
};

export const stopPreparationPod = async (
  client: PreparationPodClient,
  identity: PreparationPodIdentity,
  options: { timeoutMilliseconds?: number; intervalMilliseconds?: number } = {},
) => {
  // The delete carries the exact UID as a precondition, so another pod with this
  // name can never be deleted by this operation.
  await retryCleanup(() => client.delete(identity.name, identity.uid));
  await provePreparationPodAbsent(client, identity, options);
};

/**
 * The operation's created fact, adopted through its own create fence when the
 * create reply was lost. A pod that never reached the API stays `null`.
 */
export const recordedPreparationPod = async (
  client: PreparationPodClient,
  directory: string,
  facts: Awaited<ReturnType<typeof readPreparationPodOperation>>,
) =>
  facts.created ??
  (await adoptPreparationPod(client, facts.intent.value).then((adopted) =>
    adopted
      ? sealPreparationPodFile(join(directory, 'created.json'), preparationPodCreatedSchema, {
          schema_version: 1,
          intent_sha256: facts.intent.sha256,
          uid: adopted.uid,
        })
      : null,
  ));

/**
 * Delete every recorded run pod and prove each absent by UID. An operation whose
 * create reply was lost is adopted only through its own create fence; one that
 * never reached the API is reported instead of being fabricated.
 */
export const reconcileOwnedPreparationPods = async (
  preparation: PreparationOptions,
  createClient: () => Promise<PreparationPodClient> = () => inClusterPreparationPodClient(),
) => {
  const base = podsDirectory(preparation);
  const entries = await readdir(base).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') {
      return [];
    }
    throw error;
  });
  if (entries.some((entry) => !/^[a-f0-9-]{36}$/u.test(entry))) {
    throw new PreparationPodError(
      'PREPARATION_POD_INVALID',
      'The preparation pod directory holds an unknown entry.',
    );
  }
  const removed: string[] = [],
    createNotIssued: string[] = [];
  if (!entries.length) {
    return { removed, create_not_issued: createNotIssued };
  }
  const client = await createClient();
  for (const entry of entries) {
    const facts = await readPreparationPodOperation(preparation, join(base, entry));
    if (facts.removed) {
      continue;
    }
    if (facts.intent.value.namespace !== client.namespace) {
      throw held('A recorded preparation pod belongs to another namespace.');
    }
    const created = await recordedPreparationPod(client, join(base, entry), facts);
    if (!created) {
      createNotIssued.push(entry);
      continue;
    }
    const identity = {
      name: facts.intent.value.name,
      namespace: facts.intent.value.namespace,
      uid: created.value.uid,
    };
    await stopPreparationPod(client, identity);
    await sealPreparationPodFile(
      join(join(base, entry), 'removed.json'),
      preparationPodRemovedSchema,
      {
        schema_version: 1,
        created_sha256: created.sha256,
        uid: identity.uid,
        exit_code: null,
        pod_absent: true,
        observed_at: new Date().toISOString(),
      },
    );
    removed.push(identity.uid);
  }
  return { removed, create_not_issued: createNotIssued };
};
