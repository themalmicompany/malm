import { observeControllerHeadroom } from '../telemetry.ts';
import { readFile, statfs } from 'node:fs/promises';
import type { Database } from '../../../../database/connection.ts';
import { sql } from 'drizzle-orm';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  executionCapacityWaitSchema,
  mainLimits,
  processLimits,
  type ControllerScope,
  type controllerExecutionActionSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { countRowSchema } from '../../records.schema.ts';
import { scopeControllerConnections } from '../credential-gates.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';

export type ParentReservation = Pick<
  z.infer<typeof controllerExecutionActionSchema>,
  'scope' | 'resources' | 'automatic_trial_id'
> & { phase: z.infer<typeof controllerExecutionActionSchema>['phase'] | 'analysis' };

const MiB = 1024n ** 2n;
/**
 * Controller memory one compute-pod trial holds: its `kubectl exec` stream plus a
 * transient control helper. At the 1 GiB controller OOM in #300, the largest pair
 * held 65 MiB of anonymous memory; the rest is margin.
 */
const computeTrialBytes = 96n * MiB;
/** The controller's own Node process: 98 MiB of anonymous memory at the #300 OOM. */
const controllerBaseBytes = 98n * MiB;

type TrackedRuntime = { scope: ControllerScope; runtimeUnit: string | null | undefined };

const cgroupFile = (name: string) => readFile(`/sys/fs/cgroup/${name}`, 'utf8');

const hostMemoryAvailable = async () => {
  const available = /^MemAvailable:\s+(\d+)\s+kB$/mu.exec(
    await readFile('/proc/meminfo', 'utf8'),
  )?.[1];
  if (!available) {
    throw new Error('Controller memory headroom is unavailable.');
  }
  return BigInt(available) * 1024n;
};

/**
 * The controller container's cgroup v2 memory limit and working set (usage without
 * reclaimable inactive file cache), or null when nothing limits the container.
 */
const controllerCgroupMemory = async () => {
  // No cgroup v2 memory controller (a host process, or cgroup v1): nothing to bound.
  const limit = (
    await cgroupFile('memory.max').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return 'max';
      }
      throw error;
    })
  ).trim();
  if (limit === 'max') {
    return null;
  }
  const inactiveFile = /^inactive_file (\d+)$/mu.exec(await cgroupFile('memory.stat'))?.[1];
  if (!inactiveFile) {
    throw new Error('Controller memory headroom is unavailable.');
  }
  return {
    limit: BigInt(limit),
    workingSet: BigInt((await cgroupFile('memory.current')).trim()) - BigInt(inactiveFile),
  };
};

/**
 * Whether the controller container holds one more compute-pod trial: the limit fits its
 * base plus every tracked trial and the new one, and the live working set, which already
 * shows the tracked trials, leaves room for the new one.
 */
const controllerFitsComputeTrial = async (tracked: TrackedRuntime[]) => {
  const cgroup = await controllerCgroupMemory();
  if (!cgroup) {
    return true;
  }
  const trials = BigInt(tracked.filter(({ runtimeUnit }) => runtimeUnit === null).length) + 1n;
  return (
    controllerBaseBytes + trials * computeTrialBytes <= cgroup.limit &&
    cgroup.limit - cgroup.workingSet >= computeTrialBytes
  );
};

type ActionResources = z.infer<typeof controllerExecutionActionSchema>['resources'];

/** What the controller already holds and what it is about to start. */
export type ControllerDemand = {
  scopes: Iterable<TrackedRuntime>;
  /** True when admitting a trial, which reserves held attempts beyond the tracked scopes. */
  admission: boolean;
  actions?: Iterable<ParentReservation>;
  /** A parent action about to start instead of a trial runtime. */
  next?: { resources: ActionResources; phase: 'preparation' | 'saved' };
};

const runtimeBytes = BigInt(processLimits.memory_mib) * MiB;
const preparationBytes = (resources: ActionResources) => BigInt(resources.memory_mib + 256) * MiB;

/**
 * Pod trials are Pods, not host units: every tracked runtime keeps its full reservation
 * until it leaves the tracked set.
 */
const trackedBytes = (tracked: TrackedRuntime[]) => {
  // Grouped trials share one runtime unit and one reservation.
  const units = new Set(
    tracked.flatMap(({ scope, runtimeUnit }) =>
      runtimeUnit === null
        ? []
        : [runtimeUnit ?? 'malm-kube-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32)],
    ),
  );
  return BigInt(units.size) * runtimeBytes;
};

const actionBytes = (action: ParentReservation) => {
  switch (action.phase) {
    case 'saved':
      return BigInt(action.resources.concurrency) * runtimeBytes;
    case 'report':
    case 'analysis':
      return runtimeBytes;
    case 'preparation':
    case 'trials':
      return preparationBytes(action.resources);
  }
};

/** The next task: a parent action by its phase, else one trial runtime unless it runs in a Pod. */
const nextBytes = (config: ExecutionControllerConfig, demand: ControllerDemand) => {
  if (demand.next) {
    return demand.next.phase === 'saved'
      ? BigInt(demand.next.resources.concurrency) * runtimeBytes
      : preparationBytes(demand.next.resources);
  }
  return demand.admission && config.CONTROLLER_COMPUTE_IMAGE ? 0n : runtimeBytes;
};

const heldAttempts = async (config: ExecutionControllerConfig, pool: Database) =>
  countRowSchema.parse(
    (
      await pool.execute(
        sql`SELECT malm.controller_held_attempts(${config.CONTROLLER_ID}::uuid) AS count`,
      )
    ).rows[0],
  ).count;

const memoryRequired = async (
  config: ExecutionControllerConfig,
  pool: Database,
  demand: ControllerDemand & { scopes: TrackedRuntime[]; actions: ParentReservation[] },
) => {
  const held = await heldAttempts(config, pool);
  // An active job's runtime allowance already covers its later, non-overlapping capture child.
  const recoveryReserve = demand.admission && held > demand.scopes.length ? runtimeBytes : 0n;
  return (
    trackedBytes(demand.scopes) +
    demand.actions.reduce((total, action) => total + actionBytes(action), 0n) +
    nextBytes(config, demand) +
    recoveryReserve
  );
};

/**
 * A preparation reserves no disk: its `disk_mib` is only the runaway limit the build enforces,
 * so it starts on whatever is free and fails if the disk runs out.
 */
const reservedDiskMib = ({ phase, resources }: { phase: string; resources: ActionResources }) =>
  phase === 'preparation' || phase === 'trials' ? 0 : resources.disk_mib;

const diskRequired = (actions: ParentReservation[], next: ControllerDemand['next']) =>
  BigInt(
    actions.reduce(
      (total, action) => total + reservedDiskMib(action),
      next ? reservedDiskMib(next) : 0,
    ),
  ) * MiB;

/**
 * Reserve each tracked runtime and action plus a capture lane before admitting another task.
 * Names the binding limit, host memory, then the controller container's own memory for a
 * compute-pod trial, then disk, or null when there is headroom.
 */
export const controllerBlockingLimit = async (
  config: ExecutionControllerConfig,
  pool: Database,
  demand: ControllerDemand,
) => {
  const snapshot = { ...demand, scopes: [...demand.scopes], actions: [...(demand.actions ?? [])] };
  const available = await hostMemoryAvailable();
  const memory = await memoryRequired(config, pool, snapshot);
  const disk = await statfs(config.CONTROLLER_STATE_DIRECTORY, { bigint: true });
  const diskAvailable = disk.bavail * disk.bsize;
  const disk_required = diskRequired(snapshot.actions, demand.next);
  observeControllerHeadroom({
    memory_available: available,
    memory_reserved: memory,
    disk_available: diskAvailable,
    disk_required,
  });
  if (available < memory) {
    return 'memory';
  }
  // Admission starts a compute-pod trial, whose exec stream and helper run in this container.
  if (demand.admission && !(await controllerFitsComputeTrial(snapshot.scopes))) {
    return 'controller_memory';
  }
  return diskAvailable < disk_required ? 'disk' : null;
};

export const controllerHasHeadroom = async (...input: Parameters<typeof controllerBlockingLimit>) =>
  (await controllerBlockingLimit(...input)) === null;

/** One trial's memory reservation: its pod's main container plus the runtime process. */
export const trialReservationMib = processLimits.memory_mib + mainLimits.memory_mib;

/** Record, or with null clear, why an execution's queued trials are held. Idempotent. */
export const recordCapacityWait = (
  pool: Database,
  target: { org_id: string; execution_id: string },
  limit: Awaited<ReturnType<typeof controllerBlockingLimit>>,
) =>
  pool.transaction(async (client) => {
    await scopeControllerConnections(client, target.org_id);
    const wait =
      limit === null
        ? null
        : executionCapacityWaitSchema.parse(
            limit === 'controller_memory'
              ? { limit: 'memory', per_trial_mib: Number(computeTrialBytes / MiB) }
              : { limit, per_trial_mib: trialReservationMib },
          );
    await client.execute(
      sql`UPDATE malm.execution_states SET capacity_wait=${wait === null ? null : JSON.stringify(wait)}::jsonb
        WHERE org_id=${target.org_id}::uuid AND execution_id=${target.execution_id}::uuid
        AND capacity_wait IS DISTINCT FROM ${wait === null ? null : JSON.stringify(wait)}::jsonb`,
    );
  });
