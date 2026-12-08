import { sql } from 'drizzle-orm';
import { ApiError, redactSecrets, toJsonValue } from '@malm/contracts';
import {
  controllerFailureCauseSchema,
  controllerTrialExecutionFailureSchema,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { ZodError } from 'zod';
import type { Database } from '../../../../database/connection.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { scopeControllerConnections } from '../credential-gates.ts';
import { controllerSecretValues } from '../diagnostics.ts';
import type { ControllerLoop } from '../loop-state.ts';
import { controllerAttemptDirectory } from '../runtime.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';
import { CaptureWaitingError } from '../runtime/compute-capture.ts';

/** Capture failures one attempt may spend before it ends failed. */
export const captureFailureLimit = 5;

/** A schema violation repeats identically on every retry. */
const captureFailureIsDeterministic = (error: unknown) => error instanceof ZodError;

const captureFailureCause = (
  config: ExecutionControllerConfig,
  error: unknown,
  failures: number,
) => {
  const first = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
  const reason = redactSecrets(first, controllerSecretValues(config)).slice(0, 300);
  return controllerFailureCauseSchema.parse({
    code: 'TRIAL_CAPTURE_FAILED',
    message: `The trial's evidence could not be captured after ${String(failures)} attempt${failures === 1 ? '' : 's'}: ${reason || 'unknown cause'}`,
    next: 'Ask the operator to inspect the retained trial state, then rerun the trial.',
  });
};

/**
 * Ends a trial whose capture cannot finish. It reads the capture column raw: a
 * deterministic capture failure is often a capture row the schema now rejects,
 * which would make every locked read fail. Retained pods and storage stay for inspection.
 */
const failTrialCapture = (
  pool: Database,
  scope: ControllerScope,
  cause: ReturnType<typeof captureFailureCause>,
) =>
  pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    await client.execute(
      sql`SELECT 1 FROM malm.executions WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid FOR UPDATE`,
    );
    const key = sql`org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt} AND request_id=${scope.request_id}::uuid AND controller_id=${scope.controller_id}::uuid AND controller_epoch=${scope.controller_epoch} AND released_at IS NULL`;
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
      sql`UPDATE malm.attempts SET status='failed',retention_state='lost',failure=${toJsonValue(failure)}::jsonb,capture=jsonb_set(jsonb_set(capture,'{reserved_bytes}','0'),'{reserved_operations}','0'),released_at=clock_timestamp(),updated_at=clock_timestamp() WHERE ${key}`,
    );
    await client.execute(
      sql`UPDATE malm.executions SET status=CASE WHEN NOT EXISTS(SELECT 1 FROM malm.attempts a WHERE a.org_id=${scope.org_id} AND a.execution_id=${scope.execution_id} AND a.request_id=${scope.request_id} AND a.released_at IS NULL) THEN CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE 'finalizing' END ELSE status END,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
  });

/**
 * Runs one capture. A failure counts against the attempt; once the budget is spent, or
 * at once for a deterministic failure, the trial ends failed instead of retrying forever.
 * Returns false when the trial was failed. A waiting pod and a shutdown never count.
 */
export const boundCaptureFailures = async (
  loop: Pick<ControllerLoop, 'config' | 'pool' | 'shutdown' | 'captureFailures' | 'report'>,
  scope: ControllerScope,
  capture: () => Promise<unknown>,
) => {
  const { config, pool, shutdown, captureFailures } = loop;
  const key = controllerAttemptDirectory(config, scope);
  try {
    await capture();
    captureFailures.delete(key);
    return true;
  } catch (error) {
    if (error instanceof CaptureWaitingError || shutdown.signal.aborted) {
      throw error;
    }
    const count = (captureFailures.get(key) ?? 0) + 1;
    captureFailures.set(key, count);
    if (count < captureFailureLimit && !captureFailureIsDeterministic(error)) {
      throw error;
    }
    await loop.report(error, scope);
    await failTrialCapture(pool, scope, captureFailureCause(config, error, count));
    captureFailures.delete(key);
    return false;
  }
};
