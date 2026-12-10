import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerScopeSchema, controllerTraceMissingCause } from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { trialReleaseReceiptRowSchema } from './trial-capture.schema.ts';
import { trialCaptureKey } from './verify.ts';
import { scopeControllerConnections } from '../credential-gates.ts';

/**
 * A released, verified capture opens one automatic trial action: a review when
 * the scenario declares review expectations, otherwise a grade-only row for a
 * sealed observation. The controller enqueues it once under the release lock.
 * A finished task whose trace is missing gets the same row, already failed,
 * so it is counted as a failed review rather than dropped.
 */
export const enqueueAutomaticTrialAction = (client: Transaction, scope: ControllerScope) =>
  client.execute(sql`
    INSERT INTO malm.trial_actions(execution_id,request_id,trial_id,org_id,attempt,kind,state,grade_id,native_checkpoint,model_budget)
    SELECT a.execution_id,a.request_id,a.trial_id,a.org_id,a.attempt,
      CASE WHEN COALESCE(jsonb_array_length(e.config->'scenarios'->a.scenario_index->'expectations'),0)>0 THEN 'review' ELSE 'grade' END,
      CASE WHEN a.status='completed' THEN 'queued' ELSE 'failed' END,
      uuidv7(),a.checkpoint,
      CASE WHEN a.status='completed' AND COALESCE(jsonb_array_length(e.config->'scenarios'->a.scenario_index->'expectations'),0)>0
        THEN '{"calls":16,"tokens":524288}'::jsonb ELSE '{"calls":0,"tokens":0}'::jsonb END
    FROM malm.attempts a
    JOIN malm.executions e ON e.org_id=a.org_id AND e.id=a.execution_id
    LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
    WHERE a.org_id=${scope.org_id}::uuid AND a.execution_id=${scope.execution_id}::uuid
      AND a.trial_id=${scope.trial_id} AND a.attempt=${scope.attempt}
      AND a.request_id=${scope.request_id}::uuid AND a.controller_id=${scope.controller_id}::uuid
      AND ((a.status='completed' AND jsonb_typeof(a.capture->'manifest'->'attempts'->0->'judge_state')='object')
        OR (a.status='unknown' AND a.failure->'cause'->>'code'=${controllerTraceMissingCause.code}))
      AND a.checkpoint IS NOT NULL AND a.released_at IS NOT NULL AND a.retention_state='released'
      AND a.capture->>'release_receipt_pending'='false' AND a.capture->'verified'=a.checkpoint
      AND a.capture->'manifest'->'redaction_checked'='true'::jsonb
      AND e.current_request_id=a.request_id
      AND (s.action->>'phase' IS DISTINCT FROM 'report')
      AND EXISTS(SELECT 1 FROM malm.execution_requests r WHERE r.org_id=a.org_id AND r.id=a.request_id AND r.id=e.current_request_id AND r.kind IN ('submit','rerun'))
      AND (COALESCE(jsonb_array_length(e.config->'scenarios'->a.scenario_index->'expectations'),0)>0
        OR EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(e.config->'scenarios'->a.scenario_index->'requirements','[]'::jsonb)) r WHERE r->>'kind'='linear-observation'))
    ON CONFLICT (execution_id,request_id,trial_id) DO NOTHING
  `);

/** Read only an already committed release; this never authorizes another task or deletion. */
export const readTrialReleaseReceipt = async (pool: Database, value: ControllerScope) => {
  const scope = controllerScopeSchema.parse(value);
  const rows = await pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    return client.execute(sql`SELECT a.capture,a.checkpoint,a.pod_identity,a.retention_state,e.status
      FROM malm.attempts a JOIN malm.executions e ON e.id=a.execution_id AND e.org_id=a.org_id
      WHERE a.org_id=${scope.org_id}::uuid AND a.execution_id=${scope.execution_id}::uuid
        AND a.trial_id=${scope.trial_id} AND a.attempt=${scope.attempt}
        AND a.request_id=${scope.request_id}::uuid AND a.controller_id=${scope.controller_id}::uuid
        AND a.controller_epoch=${scope.controller_epoch} AND a.released_at IS NOT NULL`);
  });
  if (!rows.rows.length) {
    return null;
  }
  const row = trialReleaseReceiptRowSchema.parse(rows.rows[0]);
  const state = row.capture;
  const manifest = state.manifest,
    verified = state.verified,
    proof = state.release_proof;
  if (
    row.retention_state !== 'released' ||
    state.state !== 'applied' ||
    !manifest ||
    !state.sha256 ||
    !verified ||
    !proof ||
    !row.pod_identity ||
    !row.checkpoint ||
    controllerScopeSchema.keyof().options.some((key) => manifest[key] !== scope[key]) ||
    verified.key !== trialCaptureKey(manifest, state.sha256) ||
    verified.sha256 !== state.sha256 ||
    canonicalJson(toJsonValue(verified)).hash !== canonicalJson(toJsonValue(row.checkpoint)).hash ||
    canonicalJson(toJsonValue(proof.identity)).hash !==
      canonicalJson(toJsonValue(row.pod_identity)).hash ||
    state.reserved_bytes !== 0 ||
    state.reserved_operations !== 0
  ) {
    throw new ApiError(
      409,
      'TRIAL_RELEASE_CONFLICT',
      'Released capture differs from its original evidence authority.',
    );
  }
  return { capture: state, proof, status: row.status };
};

/** Clear only the receipt intent, after the matching local acknowledgement is durable. */
export const acknowledgeTrialReleaseReceipt = async (pool: Database, scope: ControllerScope) => {
  const released = await readTrialReleaseReceipt(pool, scope);
  if (!released) {
    throw new ApiError(409, 'TRIAL_RELEASE_CONFLICT', 'Original release is not committed.');
  }
  if (!released.capture.release_receipt_pending) {
    return;
  }
  await pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    await client.execute(
      sql`SELECT id FROM malm.organizations WHERE id=${scope.org_id}::uuid FOR SHARE`,
    );
    await client.execute(
      sql`SELECT id FROM malm.executions WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid FOR UPDATE`,
    );
    const acknowledged = await client.execute(
      sql`UPDATE malm.attempts SET capture=jsonb_set(capture,'{release_receipt_pending}','false'::jsonb) WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt} AND request_id=${scope.request_id}::uuid AND controller_id=${scope.controller_id}::uuid AND controller_epoch=${scope.controller_epoch} AND released_at IS NOT NULL AND retention_state='released' AND capture->'release_proof'=${toJsonValue(released.proof)}::jsonb AND capture->>'release_receipt_pending'='true' RETURNING trial_id`,
    );
    if (acknowledged.rows.length) {
      await enqueueAutomaticTrialAction(client, scope);
    }
  });
};
