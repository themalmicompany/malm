import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { ApiError, sameJson, toJsonValue } from '@malm/contracts';
import type { ControllerFailureCause, preparationOptionsSchema } from '@malm/eval-contracts';
import {
  controllerActionClaimSchema,
  controllerExecutionActionSchema,
  controllerPreparedImageSchema,
  controllerPreparationStopSchema,
  controllerPreparationClosureSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { controllerActionWorkRowSchema } from './actions.schema.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';
import {
  controllerPreparationCredentialsLive,
  scopeControllerConnections,
  type ControllerPreparationCredentialPolicy,
} from '../credential-gates.ts';
import {
  controllerActionEligible,
  lockControllerActionWork,
  staleControllerAction,
  withControllerAction,
} from './ownership.ts';
import {
  closureProofDiffers,
  frozenPreparationOptions,
  podPreparationDiffers,
  type PreparationExpectation,
} from './preparation-proof.ts';
import { adoptPreparedImage, preparedCandidate } from './preparation-reuse.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Action = z.infer<typeof controllerExecutionActionSchema>;
type WorkRow = z.infer<typeof controllerActionWorkRowSchema>;
type PreparedImage = z.infer<typeof controllerPreparedImageSchema>;
type Closure = z.infer<typeof controllerPreparationClosureSchema>;
type LockedAction = { row: WorkRow; action: Action };

export const claimControllerPreparation = (
  pool: Database,
  value: Scope,
  claim: { artifact: string; resources: z.infer<typeof preparationOptionsSchema>['resources'] },
) => {
  const scope = controllerActionClaimSchema.parse(value);
  return pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    const row = await lockControllerActionWork(client, scope);
    if (
      !row.organization_live ||
      row.cancelled ||
      row.preparation ||
      row.controller_action ||
      row.work_request.action !== 'execute' ||
      !['queued', 'preparing'].includes(row.status)
    ) {
      return null;
    }
    const action = controllerExecutionActionSchema.parse({
      protocol: 'controller_execution_action_v1',
      scope,
      phase: 'preparation',
      state: 'claimed',
      artifact_sha256: claim.artifact,
      resources: claim.resources,
      lease_expires_at: new Date(Date.now() + 120000).toISOString(),
    });
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(action)}::jsonb,preparation_claimed_at=CASE WHEN (${scope.action_revision}=1) THEN COALESCE(preparation_claimed_at,clock_timestamp()) ELSE preparation_claimed_at END,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    await client.execute(
      sql`UPDATE malm.executions SET status='preparing',updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
    return action;
  });
};

/** The launch grant commits once; an uncertain reply must be observed, never reissued. */
export const requestControllerPreparation = (
  pool: Database,
  scope: Scope,
  launch: {
    fingerprint: string;
    credentialPolicy?: readonly ControllerPreparationCredentialPolicy[] | undefined;
  },
) =>
  withControllerAction(pool, scope, async (client, row, action) => {
    const eligible = controllerActionEligible(row, action);
    if (action.phase !== 'preparation' || row.preparation) {
      throw staleControllerAction();
    }
    if (action.state !== 'claimed') {
      if (action.request_sha256 !== launch.fingerprint) {
        throw staleControllerAction();
      }
      return false;
    }
    if (!eligible) {
      throw new ApiError(
        409,
        'EXECUTION_PREPARATION_DENIED',
        'Preparation cannot start under current policy.',
      );
    }
    if (
      !(await controllerPreparationCredentialsLive(client, scope.org_id, {
        config: row.config,
        policy: launch.credentialPolicy ?? [],
      }))
    ) {
      throw new ApiError(
        409,
        'CONNECTION_REFERENCE_UNAVAILABLE',
        'A preparation credential is unavailable or overlaps an observer Connection. Restore approved access using a separate Connection.',
      );
    }
    const next = controllerExecutionActionSchema.parse({
      ...action,
      state: 'requested',
      request_sha256: launch.fingerprint,
    });
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,launch_requested_at=CASE WHEN (${scope.action_revision}=1) THEN COALESCE(launch_requested_at,clock_timestamp()) ELSE launch_requested_at END,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    return true;
  });

/** How a preparation closes: the stop proof, the controller's expectation and a user cause. */
export type PreparationClosure = {
  stopped?: Closure | undefined;
  expected?: { preparation_pod_namespace?: string } | undefined;
  cause?: ControllerFailureCause | undefined;
};

const preparationNoLongerOpen = ({ row, action }: LockedAction) =>
  action.phase !== 'preparation' ||
  row.preparation ||
  row.output_reserved_bytes ||
  row.output_reserved_operations;

const assertPreparationStopped = (
  { row, action }: LockedAction,
  proof: Closure | undefined,
  expected: PreparationClosure['expected'],
) => {
  if (!action.request_sha256 && proof?.protocol !== 'controller_preparation_before_launch_v1') {
    return;
  }
  const options = frozenPreparationOptions(action.scope, row, action);
  if (!proof || closureProofDiffers(proof, action, { options, expected })) {
    throw new ApiError(
      409,
      'EXECUTION_PREPARATION_STOP_UNCERTAIN',
      'Preserve preparation until its original processes are confirmed stopped.',
    );
  }
};

const closedPreparationAction = (
  action: Action,
  status: 'cancelled' | 'failed',
  closure: { proof?: Closure | undefined; cause?: ControllerFailureCause | undefined },
) => ({
  ...action,
  state: 'finished' as const,
  failure:
    status === 'cancelled' ? ('preparation_cancelled' as const) : ('preparation_failed' as const),
  ...(status === 'failed' && closure.cause ? { failure_cause: closure.cause } : {}),
  ...(closure.proof ? { stop_proof: closure.proof } : {}),
});

const closedExecutionStatus = (row: WorkRow, status: 'cancelled' | 'failed') => {
  if (!row.selection_manifest) {
    return status;
  }
  return row.cancelled ? 'stopping' : 'finalizing';
};

const closeLockedControllerPreparation = async (
  client: Transaction,
  locked: LockedAction,
  closure: PreparationClosure,
) => {
  const { row, action } = locked;
  const scope = action.scope;
  if (preparationNoLongerOpen(locked)) {
    throw staleControllerAction();
  }
  if (action.state === 'finished' && action.failure) {
    return action.failure === 'preparation_cancelled' ? 'cancelled' : 'failed';
  }
  const proof = closure.stopped
    ? controllerPreparationClosureSchema.parse(closure.stopped)
    : undefined;
  assertPreparationStopped(locked, proof, closure.expected);
  const started = await client.execute(
    sql`SELECT 1 FROM malm.attempts WHERE execution_id=${scope.execution_id}::uuid AND org_id=${scope.org_id}::uuid AND controller_id IS NOT NULL LIMIT 1`,
  );
  if (started.rows.length) {
    throw staleControllerAction();
  }
  const status = row.cancelled ? 'cancelled' : 'failed';
  const next = closedPreparationAction(action, status, { proof, cause: closure.cause });
  await client.execute(
    sql`UPDATE malm.attempts SET status=${status},released_at=clock_timestamp(),updated_at=clock_timestamp() WHERE execution_id=${scope.execution_id}::uuid AND org_id=${scope.org_id}::uuid AND request_id=${scope.request_id}::uuid AND status='queued' AND controller_id IS NULL AND released_at IS NULL`,
  );
  await ensureControllerExecutionState(client, scope);
  await client.execute(
    sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
  );
  await client.execute(
    sql`UPDATE malm.executions SET status=${closedExecutionStatus(row, status)},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
  );
  return status;
};

/** Never fabricate task evidence for a failed or cancelled preparation. */
export const failControllerPreparation = (
  pool: Database,
  scope: Scope,
  closure: PreparationClosure = {},
) =>
  withControllerAction(pool, scope, (client, row, action) =>
    closeLockedControllerPreparation(client, { row, action }, closure),
  );

const preparationConflict = () =>
  new ApiError(
    409,
    'EXECUTION_PREPARATION_CONFLICT',
    'Portable preparation differs from its frozen action.',
  );

/** Accept only the original stopped build and fully read-back registry image. */
export const commitControllerPreparation = (
  pool: Database,
  scope: Scope,
  prepared: {
    image: PreparedImage;
    stopped: z.infer<typeof controllerPreparationStopSchema>;
    expected?: PreparationExpectation | undefined;
  },
) =>
  withControllerAction(pool, scope, async (client, row, action) => {
    const saved = controllerPreparedImageSchema.parse(prepared.image);
    const options = frozenPreparationOptions(scope, row, action);
    const proof = controllerPreparationStopSchema.parse(prepared.stopped);
    const candidate = preparedCandidate(saved);
    if (row.prepared_image) {
      if (!sameJson(saved, row.prepared_image) || !sameJson(candidate, row.preparation)) {
        throw staleControllerAction();
      }
      return candidate;
    }
    // The controller's configured runner, not the stop proof, selects the mode,
    // so a proof cannot pick its own mode.
    const { expected } = prepared;
    if (
      !expected?.preparation_pod_mode ||
      podPreparationDiffers({ scope, action, saved, proof, options }, expected)
    ) {
      throw preparationConflict();
    }
    // The cancellation may have won the row lock after the controller's last read.
    if (row.cancelled) {
      await closeLockedControllerPreparation(client, { row, action }, { stopped: proof, expected });
      return 'cancelled' as const;
    }
    const next = {
      ...action,
      phase: 'trials' as const,
      state: 'finished' as const,
      stop_proof: proof,
    };
    await adoptPreparedImage(client, scope, { saved, candidate, next });
    return candidate;
  });
