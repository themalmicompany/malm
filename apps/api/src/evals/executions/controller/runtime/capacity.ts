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

/**
 * Reserve each tracked runtime and action plus a capture lane before admitting another task.
 * Names the binding limit, memory first, or null when there is headroom.
 */
export const controllerBlockingLimit = async (
  config: ExecutionControllerConfig,
  pool: Database,
  scopes: Iterable<{ scope: ControllerScope; runtimeUnit: string | null | undefined }>,
  admission: boolean,
  preparations: Iterable<ParentReservation> = [],
  nextPreparation?: z.infer<typeof controllerExecutionActionSchema>['resources'],
  nextPhase: 'preparation' | 'saved' = 'preparation',
) => {
  const tracked = [...scopes];
  const preparing = [...preparations];
  const runtimeBytes = BigInt(processLimits.memory_mib) * 1024n ** 2n;
  const memory = await readFile('/proc/meminfo', 'utf8');
  const available = /^MemAvailable:\s+(\d+)\s+kB$/mu.exec(memory)?.[1];
  if (!available) {
    throw new Error('Controller memory headroom is unavailable.');
  }
  // Pod trials are Pods, not host units: every tracked runtime and action keeps its
  // full reservation until it leaves the tracked set.
  let reserved = 0n;
  // Grouped trials share one runtime unit and one reservation.
  const pending = new Set(
    tracked.flatMap(({ scope, runtimeUnit }) =>
      runtimeUnit === null
        ? []
        : [runtimeUnit ?? 'malm-kube-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32)],
    ),
  );
  reserved += BigInt(pending.size) * runtimeBytes;
  for (const action of preparing) {
    if (action.phase === 'report' || action.phase === 'saved' || action.phase === 'analysis') {
      const slots = action.phase === 'saved' ? action.resources.concurrency : 1;
      reserved += BigInt(slots) * runtimeBytes;
      continue;
    }
    reserved += BigInt(action.resources.memory_mib + 256) * 1024n ** 2n;
  }
  const held = countRowSchema.parse(
    (
      await pool.execute(
        sql`SELECT malm.controller_held_attempts(${config.CONTROLLER_ID}::uuid) AS count`,
      )
    ).rows[0],
  ).count;
  // An active job's runtime allowance already covers its later, non-overlapping capture child.
  const recoveryReserve = admission && held > tracked.length ? runtimeBytes : 0n;
  const preparationBytes = nextPreparation
    ? nextPhase === 'saved'
      ? BigInt(nextPreparation.concurrency) * runtimeBytes
      : BigInt(nextPreparation.memory_mib + 256) * 1024n ** 2n
    : 0n;
  const nextRuntime =
    nextPreparation || (admission && config.CONTROLLER_COMPUTE_IMAGE) ? 0n : runtimeBytes;
  const disk = await statfs(config.CONTROLLER_STATE_DIRECTORY, { bigint: true });
  const memoryRequired = reserved + preparationBytes + nextRuntime + recoveryReserve;
  const diskRequired =
    BigInt(
      preparing.reduce(
        (total, action) => total + action.resources.disk_mib,
        nextPreparation?.disk_mib ?? 0,
      ),
    ) *
    1024n ** 2n;
  observeControllerHeadroom({
    memory_available: BigInt(available) * 1024n,
    memory_reserved: memoryRequired,
    disk_available: disk.bavail * disk.bsize,
    disk_required: diskRequired,
  });
  return BigInt(available) * 1024n < memoryRequired
    ? 'memory'
    : disk.bavail * disk.bsize < diskRequired
      ? 'disk'
      : null;
};

export const controllerHasHeadroom = async (...input: Parameters<typeof controllerBlockingLimit>) =>
  (await controllerBlockingLimit(...input)) === null;

/** One trial's memory reservation: its pod's main container plus the runtime process. */
export const trialReservationMib = processLimits.memory_mib + mainLimits.memory_mib;

/** Record, or with null clear, why an execution's queued trials are held. Idempotent. */
export const recordCapacityWait = (
  pool: Database,
  target: { org_id: string; execution_id: string },
  limit: 'memory' | 'disk' | null,
) =>
  pool.transaction(async (client) => {
    await scopeControllerConnections(client, target.org_id);
    const wait =
      limit === null
        ? null
        : executionCapacityWaitSchema.parse({ limit, per_trial_mib: trialReservationMib });
    await client.execute(
      sql`UPDATE malm.execution_states SET capacity_wait=${wait === null ? null : JSON.stringify(wait)}::jsonb
        WHERE org_id=${target.org_id}::uuid AND execution_id=${target.execution_id}::uuid
        AND capacity_wait IS DISTINCT FROM ${wait === null ? null : JSON.stringify(wait)}::jsonb`,
    );
  });
