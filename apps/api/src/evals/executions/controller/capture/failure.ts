import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { ApiError, redactSecrets, toJsonValue } from '@malm/contracts';
import {
  controllerFailureCauseSchema,
  controllerTrialExecutionFailureSchema,
} from '@malm/eval-contracts';
import type { ControllerFailureCause, ControllerScope } from '@malm/eval-contracts';
import { ZodError } from 'zod';
import type { Database } from '../../../../database/connection.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerRequestedFactSchema } from '../config.schema.ts';
import { scopeControllerConnections } from '../credential-gates.ts';
import { ControllerOperationError, controllerSecretValues } from '../diagnostics.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';
import type { ControllerLoop } from '../loop-state.ts';
import { retainedControllerRuntime } from '../release.ts';
import { controllerAttemptDirectory } from '../runtime.ts';
import { releaseSettledComputeGroup } from '../runtime/compute-lifecycle.ts';
import { computeAllocationSchema, computeCaptureFailedSchema } from '../runtime/compute.schema.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { computeCollectionFailureSchema } from './capture.schema.ts';

/**
 * A capture or recovery ends failed only after this many failures spread over this long, so a
 * short object-store or API outage never costs a trial its evidence or resources.
 */
const captureFailureLimit = 5;
const captureFailureWindowMs = 30 * 60_000;

/** A schema violation, or a collector error recorded before publication, repeats on every retry. */
const captureFailureIsDeterministic = async (root: string, error: unknown) =>
  error instanceof ZodError ||
  Boolean(
    await optionalControllerFact(
      join(root, 'compute-collection-failed.json'),
      computeCollectionFailureSchema,
    ),
  );

const trialFailureCause = (
  config: ExecutionControllerConfig,
  error: unknown,
  { code, failed }: { code: string; failed: string },
) => {
  // A ZodError message is a JSON array, so its first line is only `[`.
  const reason =
    error instanceof ZodError
      ? error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join('.') || 'value'}: ${issue.message}`)
          .join('; ')
      : ((error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '');
  const safe = redactSecrets(reason, controllerSecretValues(config)).slice(0, 300);
  return controllerFailureCauseSchema.parse({
    code,
    message: `${failed}: ${safe || 'unknown cause'}`,
    next: 'Rerun this trial with malm execution rerun --trial.',
  });
};

const cancelRequested = async (pool: Database, scope: ControllerScope) =>
  pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    const result = await client.execute(
      sql`SELECT 1 FROM malm.executions WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid AND cancel_requested_at IS NOT NULL`,
    );
    return result.rows.length > 0;
  });

/**
 * Ends the attempt `failed`, or `cancelled` under a cancel request, with no checkpoint. A capture
 * ends only a started task and a recovery only an unstarted one. It reads the capture column raw:
 * a deterministic failure is often a capture row the schema now rejects.
 */
const failTrial = (
  pool: Database,
  scope: ControllerScope,
  { cause, started }: { cause: ControllerFailureCause; started: boolean },
) =>
  pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    await client.execute(
      sql`SELECT 1 FROM malm.executions WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid FOR UPDATE`,
    );
    const key = sql`org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt} AND request_id=${scope.request_id}::uuid AND controller_id=${scope.controller_id}::uuid AND controller_epoch=${scope.controller_epoch} AND released_at IS NULL AND may_have_started=${started}`;
    const held = (
      await client.execute(
        sql`SELECT COALESCE((capture->>'reserved_bytes')::bigint,0) AS bytes,COALESCE((capture->>'reserved_operations')::bigint,0) AS operations FROM malm.attempts WHERE ${key} FOR UPDATE`,
      )
    ).rows[0];
    if (!held) {
      throw new ApiError(409, 'TRIAL_SCOPE_STALE', 'Controller ownership changed.');
    }
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET reserved_bytes=reserved_bytes-${String(held['bytes'])}::bigint,reserved_operations=reserved_operations-${String(held['operations'])}::bigint,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    const failure = controllerTrialExecutionFailureSchema.parse({
      protocol: 'trial_execution_failed_v1',
      scope,
      cause,
    });
    await client.execute(
      sql`UPDATE malm.attempts SET status=CASE WHEN EXISTS(SELECT 1 FROM malm.executions e WHERE e.org_id=${scope.org_id} AND e.id=${scope.execution_id} AND e.cancel_requested_at IS NOT NULL) THEN 'cancelled' ELSE 'failed' END,retention_state='lost',failure=${toJsonValue(failure)}::jsonb,checkpoint=NULL,capture=jsonb_set(jsonb_set(capture,'{reserved_bytes}','0'),'{reserved_operations}','0'),released_at=clock_timestamp(),updated_at=clock_timestamp() WHERE ${key}`,
    );
    // Like releaseCapturedTrial: a run with a parent report waits in `finalizing` for it; a
    // single trial without a prepared image has no report, so it settles here.
    await client.execute(
      sql`UPDATE malm.executions e SET status=CASE
        WHEN EXISTS(SELECT 1 FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id AND a.request_id=${scope.request_id} AND a.released_at IS NULL)
          THEN CASE WHEN e.cancel_requested_at IS NOT NULL THEN 'stopping' ELSE e.status END
        WHEN NOT EXISTS(SELECT 1 FROM malm.execution_states s WHERE s.org_id=e.org_id AND s.execution_id=e.id AND s.prepared_image IS NOT NULL)
          AND COALESCE((e.selection->'manifest'->>'count')::int,jsonb_array_length(e.selection->'trials'))=1
          THEN CASE WHEN e.cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE 'failed' END
        ELSE 'finalizing' END,updated_at=clock_timestamp()
        WHERE e.org_id=${scope.org_id}::uuid AND e.id=${scope.execution_id}::uuid`,
    );
  });

/** Records the failed member's share of its compute group as free, for whichever member releases it. */
const recordFailedCompute = async (
  config: ExecutionControllerConfig,
  failed: { scope: ControllerScope; cause: ControllerFailureCause },
) => {
  const root = controllerAttemptDirectory(config, failed.scope);
  const runtime = await optionalControllerFact(
    join(root, 'runtime-requested.json'),
    controllerRequestedFactSchema,
  );
  if (!runtime?.compute_name) {
    return null;
  }
  const path = join(root, 'capture-failed.json');
  if (!(await optionalControllerFact(path, computeCaptureFailedSchema))) {
    await saveControllerFact(path, { ...failed, compute_name: runtime.compute_name });
  }
  // An unstarted member may end before its pod was placed; a sibling then adopts and releases it.
  const allocation = await optionalControllerFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', runtime.compute_name, 'placement.json'),
    computeAllocationSchema,
  );
  return allocation && { allocation, group: runtime.runtime_group ?? [failed.scope], root };
};

type CaptureLoop = Pick<
  ControllerLoop,
  'config' | 'pool' | 'shutdown' | 'captureFailures' | 'report'
>;

/** Ends the trial with its failure code and cause, then frees its share of the compute group. */
const endFailedTrial = async (
  loop: CaptureLoop,
  scope: ControllerScope,
  {
    error,
    started,
    ...failure
  }: { error: unknown; code: string; failed: string; started: boolean },
) => {
  const { config, pool } = loop;
  await loop.report(error, scope);
  const cause = trialFailureCause(config, error, failure);
  const compute = await recordFailedCompute(config, { scope, cause });
  await failTrial(pool, scope, { cause, started });
  if (compute) {
    // shortcut: a group release that fails here is retried only by another member's release;
    // a lone member's workspace then stays for an operator. Upgrade if that shows up in runs.
    await releaseSettledComputeGroup(await retainedControllerRuntime(config, compute.root), pool, {
      allocation: compute.allocation,
      scopes: compute.group,
    }).catch((release: unknown) => loop.report(release, scope));
  }
};

/** Counts one failure; true once the budget is spent: enough failures over a long enough window. */
const spendCaptureFailure = (loop: CaptureLoop, key: string) => {
  const seen = loop.captureFailures.get(key) ?? { count: 0, since: Date.now() };
  seen.count++;
  loop.captureFailures.set(key, seen);
  return seen.count >= captureFailureLimit && Date.now() - seen.since >= captureFailureWindowMs;
};

/**
 * Runs one capture or recovery. A failure is retried until the budget is spent, at once for a
 * deterministic failure or, on a cancelled run, one `cancelEnds` accepts; then `end` ends the
 * trial instead of holding the run forever. Returns false when the trial was ended.
 */
const boundTrialFailures = async (
  loop: CaptureLoop,
  scope: ControllerScope,
  {
    run,
    end,
    cancelEnds,
  }: {
    run: () => Promise<unknown>;
    end: (error: unknown) => Promise<void>;
    cancelEnds: (error: unknown) => boolean;
  },
) => {
  const key = controllerAttemptDirectory(loop.config, scope);
  try {
    await run();
    loop.captureFailures.delete(key);
    return true;
  } catch (error) {
    if (loop.shutdown.signal.aborted) {
      throw error;
    }
    const ends =
      spendCaptureFailure(loop, key) ||
      (await captureFailureIsDeterministic(key, error)) ||
      (cancelEnds(error) && (await cancelRequested(loop.pool, scope)));
    if (!ends) {
      throw error;
    }
    await end(error);
    loop.captureFailures.delete(key);
    return false;
  }
};

export const boundCaptureFailures = (
  loop: CaptureLoop,
  scope: ControllerScope,
  capture: () => Promise<unknown>,
) =>
  boundTrialFailures(loop, scope, {
    run: capture,
    end: (error) =>
      endFailedTrial(loop, scope, {
        error,
        code: 'TRIAL_CAPTURE_FAILED',
        failed: "The trial's evidence could not be captured",
        started: true,
      }),
    cancelEnds: () => true,
  });

/**
 * Ends an unstarted trial whose recovery keeps failing with `TRIAL_RECOVERY_FAILED`. A cancelled
 * run ends it at once only when its pod was never placed; another failure gets the normal budget,
 * since a retry may still stop and release its resources. Whatever the recovery could not prove
 * stays in place for the operator, named by the diagnostic receipt.
 */
export const boundRecoveryFailures = async (
  loop: CaptureLoop,
  scope: ControllerScope,
  recover: () => Promise<string>,
) => {
  let outcome = 'trial-recovery-failed';
  await boundTrialFailures(loop, scope, {
    run: async () => {
      outcome = await recover();
    },
    end: (error) =>
      endFailedTrial(loop, scope, {
        error,
        code: 'TRIAL_RECOVERY_FAILED',
        failed: 'The controller could not recover the trial',
        started: false,
      }),
    cancelEnds: (error) =>
      error instanceof ControllerOperationError && error.code === 'COMPUTE_PLACEMENT_INCOMPLETE',
  });
  return outcome;
};
