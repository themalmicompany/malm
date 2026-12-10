import { and, eq, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerClaimSchema,
  controllerScopeSchema,
  trialLaunchIntentSchema,
  trialPodIdentitySchema,
  kubernetesStopProofSchema,
  controllerNoStartProofSchema,
  controllerRuntimeGroupId,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { attempts, executions, organizations } from '../../database/tables/index.ts';
import {
  controllerAttemptRowSchema,
  controllerGateRowSchema,
  controllerCapacitySchema,
  controllerInterruptionSchema,
} from './ownership.schema.ts';
import type { z } from 'zod';
import { initialTrialCapture } from './capture/reservation.ts';
import { controllerCredentialsLive, scopeControllerConnections } from './credential-gates.ts';
import { controllerTrialLeaseMs } from './lease.ts';
import { ensureControllerExecutionState } from './execution-state.ts';

/**
 * Lock organization, execution and attempt in that order; no external I/O runs here. The
 * organization lock is shared: it only orders controller work against suspension, so another
 * execution of the same organization never waits for it.
 */
const lockAttempt = async (client: Transaction, scope: z.infer<typeof controllerClaimSchema>) => {
  await scopeControllerConnections(client, scope.org_id);
  const organization = await client
    .select({
      live: sql<boolean>`status='active'`,
    })
    .from(organizations)
    .where(eq(organizations.id, scope.org_id))
    .for('share');
  const execution = await client.execute(
    sql`SELECT e.is_materialized AND e.cancel_requested_at IS NULL AND e.status IN ('queued','preparing','running') AND r.kind IN ('submit','rerun') AS live FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id WHERE e.org_id=${scope.org_id}::uuid AND e.id=${scope.execution_id}::uuid AND e.current_request_id=${scope.request_id}::uuid FOR UPDATE OF e`,
  );
  const attempts = await client.execute(
    sql`SELECT controller_id,controller_epoch,lease_expires_at AS controller_lease_expires_at,COALESCE(lease_expires_at>clock_timestamp(),false) AS lease_live,status,released_at,launch_intent,may_have_started AS task_may_have_started,pod_identity,retention_state,capture,checkpoint,failure AS safe_failure FROM malm.attempts WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt} AND request_id=${scope.request_id}::uuid FOR UPDATE`,
  );
  if (!organization.length || !execution.rows.length || !attempts.rows.length) {
    throw new ApiError(409, 'TRIAL_SCOPE_STALE', 'Controller attempt identity is unavailable.');
  }
  return {
    row: controllerAttemptRowSchema.parse(attempts.rows[0]),
    eligible:
      controllerGateRowSchema.parse(organization[0]).live &&
      controllerGateRowSchema.parse(execution.rows[0]).live,
  };
};

export const attemptKey = (scope: ControllerScope | z.infer<typeof controllerClaimSchema>) =>
  and(
    eq(attempts.org_id, scope.org_id),
    eq(attempts.execution_id, scope.execution_id),
    eq(attempts.trial_id, scope.trial_id),
    eq(attempts.attempt, scope.attempt),
    eq(attempts.request_id, scope.request_id),
  );

/** An expired owner is never replaced by claiming the same attempt. */
export const claimTrialAttempt = async (
  pool: Database,
  value: z.infer<typeof controllerClaimSchema>,
) => {
  const claim = controllerClaimSchema.parse(value);
  return pool.transaction(async (client) => {
    await scopeControllerConnections(client, claim.org_id);
    const { row, eligible } = await lockAttempt(client, claim);
    await client.execute(
      sql`UPDATE malm.executions SET last_admission_at=clock_timestamp() WHERE org_id=${claim.org_id}::uuid AND id=${claim.execution_id}::uuid`,
    );
    if (!eligible || row.controller_id || row.status !== 'queued' || row.released_at) {
      return null;
    }
    const capacity = controllerCapacitySchema.parse(
      (
        await client.execute(sql`SELECT
      (r.resources->>'concurrency')::numeric AS execution_capacity,
      (SELECT count(*) FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id AND a.controller_id IS NOT NULL AND a.released_at IS NULL) AS execution_held
      FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id WHERE e.org_id=${claim.org_id}::uuid AND e.id=${claim.execution_id}::uuid`)
      ).rows[0],
    );
    if (capacity.execution_held >= capacity.execution_capacity) {
      return null;
    }
    const scope = controllerScopeSchema.parse({
      ...claim,
      controller_epoch: row.controller_epoch + 1,
    });
    await client
      .update(attempts)
      .set({
        controller_id: scope.controller_id,
        controller_epoch: scope.controller_epoch,
        lease_expires_at: sql`clock_timestamp()+make_interval(secs => ${controllerTrialLeaseMs / 1000})`,
        status: 'preparing',
        retention_state: 'reserved',
        capture: initialTrialCapture(),
        claimed_at: sql`clock_timestamp()`,
        updated_at: sql`clock_timestamp()`,
      })
      .where(attemptKey(scope));
    await client
      .update(executions)
      .set({ status: 'preparing', updated_at: sql`clock_timestamp()` })
      .where(
        and(
          eq(executions.org_id, scope.org_id),
          eq(executions.id, scope.execution_id),
          eq(executions.status, 'queued'),
        ),
      );
    return scope;
  });
};

/** Matching identity permits observation after lease loss; new work needs a live gate. */
export const withControllerAttempt = async <T>(
  pool: Database,
  value: ControllerScope,
  work: (
    client: Transaction,
    row: z.infer<typeof controllerAttemptRowSchema>,
    startable: boolean,
  ) => Promise<T>,
) => {
  const scope = controllerScopeSchema.parse(value);
  return pool.transaction(async (client) => {
    const { row, eligible } = await lockAttempt(client, scope);
    if (
      row.controller_id !== scope.controller_id ||
      row.controller_epoch !== scope.controller_epoch ||
      row.released_at
    ) {
      throw new ApiError(409, 'TRIAL_SCOPE_STALE', 'Controller ownership changed.');
    }
    return work(
      client,
      row,
      eligible &&
        row.lease_live &&
        !['unknown', 'stopping', 'cancelled', 'completed', 'failed'].includes(row.status),
    );
  });
};

/** Persist the exact launch before Kubernetes I/O; changing an existing intent conflicts. */
export const pinTrialLaunch = async (
  pool: Database,
  scope: ControllerScope,
  value: z.infer<typeof trialLaunchIntentSchema>,
) => {
  const intent = trialLaunchIntentSchema.parse(value);
  return withControllerAttempt(pool, scope, async (client, row, startable) => {
    if (!startable || !(await controllerCredentialsLive(client, scope))) {
      throw new ApiError(
        409,
        'ATTEMPT_NOT_STARTABLE',
        'Cancellation, policy or lease prevents this launch.',
      );
    }
    if (row.launch_intent) {
      if (
        canonicalJson(toJsonValue(row.launch_intent)).hash !==
        canonicalJson(toJsonValue(intent)).hash
      ) {
        throw new ApiError(
          409,
          'ATTEMPT_LAUNCH_CONFLICT',
          'Attempt already has a different launch intent.',
        );
      }
      return row.launch_intent;
    }
    await client
      .update(attempts)
      .set({ launch_intent: intent, retention_state: 'held', updated_at: sql`clock_timestamp()` })
      .where(attemptKey(scope));
    return intent;
  });
};

/** A delayed acknowledgement can record facts, but cannot replace a recorded runtime. */
export const recordTrialPod = async (
  pool: Database,
  scope: ControllerScope,
  value: z.infer<typeof trialPodIdentitySchema>,
) => {
  const identity = trialPodIdentitySchema.parse(value);
  return withControllerAttempt(pool, scope, async (client, row) => {
    const preserved =
      !row.pod_identity ||
      canonicalJson(toJsonValue({ ...identity, ...row.pod_identity })).hash ===
        canonicalJson(toJsonValue(identity)).hash;
    if (
      !row.launch_intent ||
      row.launch_intent.pod_name !== identity.name ||
      row.launch_intent.namespace !== identity.namespace ||
      !preserved
    ) {
      throw new ApiError(
        409,
        'ATTEMPT_RUNTIME_CONFLICT',
        'Observed runtime differs from the recorded attempt.',
      );
    }
    await client
      .update(attempts)
      .set({ pod_identity: identity, updated_at: sql`clock_timestamp()` })
      .where(attemptKey(scope));
    return identity;
  });
};

export const renewTrialLease = (pool: Database, scope: ControllerScope) =>
  withControllerAttempt(pool, scope, async (client, _row, startable) => {
    if (!startable || !(await controllerCredentialsLive(client, scope))) {
      return false;
    }
    await client
      .update(attempts)
      .set({
        lease_expires_at: sql`clock_timestamp()+make_interval(secs => ${controllerTrialLeaseMs / 1000})`,
        updated_at: sql`clock_timestamp()`,
      })
      .where(attemptKey(scope));
    return true;
  });

/** Commit one launch grant after placement; a lost reply never permits a second grant. */
export const grantTrialStart = async (
  pool: Database,
  scope: ControllerScope,
  value: z.infer<typeof trialPodIdentitySchema>,
  assertLease?: () => void,
) => {
  const identity = trialPodIdentitySchema.parse(value);
  return withControllerAttempt(pool, scope, async (client, row, startable) => {
    if (
      !startable ||
      row.status !== 'preparing' ||
      row.task_may_have_started ||
      !identity.node_name ||
      !identity.node_uid ||
      !identity.volume_uid ||
      !row.pod_identity ||
      canonicalJson(toJsonValue(row.pod_identity)).hash !==
        canonicalJson(toJsonValue(identity)).hash
    ) {
      throw new ApiError(
        409,
        'ATTEMPT_NOT_STARTABLE',
        'This attempt cannot receive another launch grant.',
      );
    }
    if (!(await controllerCredentialsLive(client, scope))) {
      throw new ApiError(
        409,
        'ATTEMPT_NOT_STARTABLE',
        'An original target credential is unavailable or overlaps an observer Connection. Restore approved access before starting a new attempt.',
      );
    }
    assertLease?.();
    await client
      .update(attempts)
      .set({
        status: 'running',
        may_have_started: true,
        started_at: sql`clock_timestamp()`,
        updated_at: sql`clock_timestamp()`,
      })
      .where(attemptKey(scope));
    await client
      .update(executions)
      .set({
        status: 'running',
        updated_at: sql`clock_timestamp()`,
      })
      .where(and(eq(executions.org_id, scope.org_id), eq(executions.id, scope.execution_id)));
    assertLease?.();
    return identity;
  });
};

/** Finalization remains held until the evidence acknowledgement/release protocol completes. */
export const holdTrialFinalization = (
  pool: Database,
  scope: ControllerScope,
  value: z.infer<typeof kubernetesStopProofSchema>,
  uncertain = false,
) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    const proof = kubernetesStopProofSchema.parse(value);
    if (
      !row.pod_identity ||
      canonicalJson(toJsonValue(row.pod_identity)).hash !==
        canonicalJson(toJsonValue(proof.identity)).hash ||
      Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000
    ) {
      throw new ApiError(
        409,
        'ATTEMPT_STOP_UNCONFIRMED',
        'Current runtime stop proof is required before finalization.',
      );
    }
    await client
      .update(attempts)
      .set({
        status:
          row.capture?.state === 'applied' ? (uncertain ? 'unknown' : row.status) : 'finalizing',
        ...(uncertain && !controllerInterruptionSchema.safeParse(row.safe_failure).success
          ? {
              failure: {
                protocol: 'controller_interrupted_runtime_v1' as const,
                scope,
                proof,
              },
            }
          : {}),
        updated_at: sql`clock_timestamp()`,
      })
      .where(attemptKey(scope));
    await client
      .update(executions)
      .set({
        status: sql`CASE WHEN cancel_requested_at IS NOT NULL THEN 'stopping' WHEN EXISTS(SELECT 1 FROM malm.attempts a WHERE a.org_id=${scope.org_id} AND a.execution_id=${scope.execution_id} AND a.request_id=${scope.request_id} AND a.released_at IS NULL AND (a.trial_id<>${scope.trial_id} OR a.attempt<>${scope.attempt})) THEN 'running' ELSE 'finalizing' END`,
        updated_at: sql`clock_timestamp()`,
      })
      .where(and(eq(executions.org_id, scope.org_id), eq(executions.id, scope.execution_id)));
  });

export const markTrialUncertain = (pool: Database, scope: ControllerScope) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    if (['completed', 'failed', 'cancelled'].includes(row.status)) {
      return;
    }
    await client
      .update(attempts)
      .set({ status: 'unknown', updated_at: sql`clock_timestamp()` })
      .where(attemptKey(scope));
  });

/** Expiry records uncertainty; it never releases reservations, disks or task ownership. */
export const expireControllerAttempts = async (pool: Database) => {
  const candidates = await pool.execute(
    sql`SELECT * FROM malm.pending_controller_expired_executions(100)`,
  );
  const expired: Record<string, unknown>[] = [];
  for (const candidate of candidates.rows) {
    if (expired.length >= 100) {
      break;
    }
    const orgId = String(candidate['org_id']);
    const executionId = String(candidate['execution_id']);
    const rows = await pool.transaction(async (client) => {
      await scopeControllerConnections(client, orgId);
      return client.execute(sql`UPDATE malm.attempts SET status='unknown',updated_at=clock_timestamp()
        WHERE org_id=${orgId}::uuid AND execution_id=${executionId}::uuid
          AND (execution_id,trial_id,attempt) IN (
            SELECT execution_id,trial_id,attempt FROM malm.attempts
            WHERE org_id=${orgId}::uuid AND execution_id=${executionId}::uuid
              AND controller_id IS NOT NULL AND lease_expires_at<=clock_timestamp()
              AND released_at IS NULL AND status NOT IN ('completed','failed','cancelled','unknown')
            ORDER BY lease_expires_at,execution_id,trial_id,attempt FOR UPDATE SKIP LOCKED LIMIT ${100 - expired.length})
        RETURNING execution_id,trial_id,attempt AS attempt`);
    });
    expired.push(...rows.rows);
  }
  return expired;
};

/** No paid grant, no remaining resource: release the original reservation without a fake capture. */
export const releaseUnstartedTrial = (
  pool: Database,
  scope: ControllerScope,
  value: z.infer<typeof controllerNoStartProofSchema>,
) =>
  pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    const proof = controllerNoStartProofSchema.parse(value);
    const { row } = await lockAttempt(client, scope);
    const scopeHash = canonicalJson(toJsonValue(scope)).hash;
    const group = proof.runtime_group;
    const unit = 'malm-kube-' + (group ? controllerRuntimeGroupId(group) : scopeHash.slice(0, 32));
    // An in_cluster host is identified by its runner field, not by the absence
    // of a systemd group; `'runner' in proof.host` narrows to that literal.
    const hostGroup = 'runner' in proof.host ? undefined : proof.host.group;
    if (
      row.controller_id !== scope.controller_id ||
      row.controller_epoch !== scope.controller_epoch ||
      row.task_may_have_started ||
      (group && !group.some((member) => canonicalJson(toJsonValue(member)).hash === scopeHash)) ||
      proof.host.unit !== unit ||
      (hostGroup !== undefined && hostGroup !== '/system.slice/' + unit + '.service') ||
      canonicalJson(toJsonValue(proof.scope)).hash !== canonicalJson(toJsonValue(scope)).hash ||
      Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000 ||
      Math.abs(Date.now() - Date.parse(proof.host.observed_at)) > 60000
    ) {
      throw new ApiError(
        409,
        'ATTEMPT_START_UNCERTAIN',
        'An uncertain task grant cannot be released as unstarted.',
      );
    }
    if (row.released_at) {
      return;
    }
    const capture = row.capture;
    if (
      !capture ||
      capture.state !== 'reserved' ||
      capture.manifest ||
      capture.active ||
      row.checkpoint
    ) {
      throw new ApiError(
        409,
        'ATTEMPT_START_UNCERTAIN',
        'Unstarted release conflicts with retained capture state.',
      );
    }
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET reserved_bytes=reserved_bytes-${capture.reserved_bytes},reserved_operations=reserved_operations-${capture.reserved_operations},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    await client
      .update(attempts)
      .set({
        status: sql`CASE WHEN EXISTS(SELECT 1 FROM malm.executions e WHERE e.org_id=${scope.org_id} AND e.id=${scope.execution_id} AND e.cancel_requested_at IS NOT NULL) THEN 'cancelled' ELSE 'failed' END`,
        retention_state: 'released',
        capture: { ...capture, reserved_bytes: 0, reserved_operations: 0 },
        failure: proof,
        released_at: sql`clock_timestamp()`,
        updated_at: sql`clock_timestamp()`,
      })
      .where(attemptKey(scope));
    await client.execute(
      sql`UPDATE malm.executions SET status=CASE WHEN NOT EXISTS(SELECT 1 FROM malm.attempts a WHERE a.org_id=${scope.org_id} AND a.execution_id=${scope.execution_id} AND a.request_id=${scope.request_id} AND a.released_at IS NULL) THEN CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' WHEN is_materialized AND NOT EXISTS(SELECT 1 FROM malm.attempts a WHERE a.org_id=${scope.org_id} AND a.execution_id=${scope.execution_id} AND a.request_id=${scope.request_id} AND a.may_have_started) THEN 'failed' ELSE 'finalizing' END ELSE status END,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
  });
