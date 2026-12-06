import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { z } from 'zod';
import type { PreparationOptions } from '../prepare.schema.ts';
import { observePreparationSlice } from './resources.ts';
import { resourceDirectory, readResourceFile, sealResourceFile } from './resource-files.ts';
import { fenceContainers, containersDirectory } from './containers/journal.ts';
import { processIdentity } from '../../runtime/linux-process.ts';
import { containerFenceSchema } from './containers/containers.schema.ts';
import { reconcileOwnedPreparationContainers } from './containers/reconcile.ts';
import { preparationDrainedSchema } from './context.schema.ts';
import type { preparationContextSchema } from './context.schema.ts';
import { preparationPodRunner } from '../pod-mode.ts';
import { reconcileOwnedPreparationPods } from './pods/lifecycle.ts';

const contexts = new AsyncLocalStorage<z.infer<typeof preparationContextSchema> | undefined>();
export const currentPreparationDocker = () => contexts.getStore();

export const performPreparationDocker = <T>(
  context: z.infer<typeof preparationContextSchema>,
  operation: (signal: AbortSignal) => Promise<T>,
) => {
  if (context.state !== 'open') {
    throw new Error('Preparation Docker admission is permanently closed.');
  }
  context.signal.throwIfAborted();
  const pending = context.queue.then(async () => {
    if (context.state !== 'open') {
      throw new Error('Preparation Docker admission is permanently closed.');
    }
    context.signal.throwIfAborted();
    return operation(context.signal);
  });
  const settled = pending.then(
    () => undefined,
    () => undefined,
  );
  context.pending.add(settled);
  context.queue = settled;
  void settled.then(() => context.pending.delete(settled));
  return pending;
};

export const withPreparationDocker = async <T>(
  preparation: PreparationOptions | undefined,
  run: () => Promise<T>,
) => {
  if (!preparation) {
    return contexts.run(undefined, run);
  }
  const runner = preparationPodRunner();
  const resource = runner === 'host' ? await observePreparationSlice(preparation) : undefined;
  if (
    resource &&
    !(await readFile('/proc/self/cgroup', 'utf8'))
      .trim()
      .startsWith(`0::${resource.active.cgroup}/`)
  ) {
    throw new Error('Preparation process must run inside its frozen resource slice.');
  }
  const cancellation = new AbortController();
  const context: z.infer<typeof preparationContextSchema> = {
    preparation,
    runner,
    signal: cancellation.signal,
    state: 'open',
    pending: new Set(),
    queue: Promise.resolve(),
  };
  const stop = () => {
    cancellation.abort();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const outcome = await (async () => {
    try {
      return { passed: true as const, value: await contexts.run(context, run) };
    } catch (error) {
      return {
        passed: false as const,
        error: error instanceof Error ? error : new Error('Preparation failed.', { cause: error }),
      };
    }
  })();
  context.state = 'closing';
  const unfinished = outcome.passed && context.pending.size > 0;
  try {
    if (runner === 'pod') {
      // The coordinator pod is the scope and its UID-checked deletion is the stop
      // proof; there is no systemd slice or Docker journal to drain here.
      cancellation.abort();
      await Promise.allSettled([...context.pending]);
      await reconcileOwnedPreparationPods(preparation);
      if (unfinished) {
        throw new Error('Preparation returned before its pod operations completed.');
      }
    } else {
      try {
        await fenceContainers(preparation);
      } catch (error) {
        cancellation.abort();
        await Promise.allSettled([...context.pending]);
        throw error;
      }
      cancellation.abort();
      await Promise.allSettled([...context.pending]);
      const drained = await reconcileOwnedPreparationContainers(preparation);
      const fence = await readResourceFile(
        join(containersDirectory(preparation), 'fence.json'),
        containerFenceSchema,
      );
      if (!resource) {
        throw new Error('Preparation host resource proof is missing.');
      }
      await sealResourceFile(
        join(resourceDirectory(preparation), 'coordinator-drained.json'),
        preparationDrainedSchema,
        {
          schema_version: 1,
          preparation_sha256: canonicalJson(toJsonValue(preparation)).hash,
          resource_active_sha256: resource.active_sha256,
          fence_sha256: fence.sha256,
          controller: await processIdentity(),
          removed_sha256: drained.removed
            .map((record) => canonicalJson(toJsonValue(record)).hash)
            .sort(),
          create_not_issued: drained.create_not_issued.toSorted(),
          child_operations_settled: true,
          node_scope_requires_stop: true,
        },
      );
      if (unfinished) {
        throw new Error('Preparation returned before its Docker operations completed.');
      }
    }
  } finally {
    cancellation.abort();
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
  if (!outcome.passed) {
    throw outcome.error;
  }
  return outcome.value;
};
