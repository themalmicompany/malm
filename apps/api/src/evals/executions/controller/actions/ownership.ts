import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { ApiError, canonicalJson, sameJson, toJsonValue } from '@malm/contracts';
import type { ControllerFailureCause, preparationOptionsSchema } from '@malm/eval-contracts';
import {
  controllerActionClaimSchema,
  controllerExecutionActionSchema,
  controllerPreparedImageSchema,
  controllerPreparationStopSchema,
  controllerPreparationClosureSchema,
  controllerPreparationRequest,
  preparationOptionsFromRequest,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { controllerActionWorkRowSchema } from './actions.schema.ts';
import { controllerPreparationPodName } from './preparation-pod.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';
import { scopeControllerConnections } from '../credential-gates.ts';
import {
  controllerPreparationCredentialsLive,
  type ControllerPreparationCredentialPolicy,
} from '../credential-gates.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Action = z.infer<typeof controllerExecutionActionSchema>;
type WorkRow = z.infer<typeof controllerActionWorkRowSchema>;
const stale = () =>
  new ApiError(409, 'EXECUTION_ACTION_STALE', 'Execution action ownership changed.');

export const lockControllerActionWork = async (
  client: Transaction,
  scope: Scope,
  trial?: string,
) => {
  await client.execute(
    sql`SELECT id FROM malm.organizations WHERE id=${scope.org_id} FOR NO KEY UPDATE`,
  );
  const result = await client.execute(
    sql`SELECT e.org_id,e.evaluation_id,e.id AS execution_id,e.config AS config,e.review_agents,e.inputs AS input_manifest,r.request AS work_request,e.selection->'manifest' AS selection_manifest,e.materialized_count,e.is_materialized AS materialization_complete,r.resources AS resources,s.action AS controller_action,(SELECT jsonb_build_object('trial_id',t.trial_id,'action',t.automatic_action) FROM malm.trial_actions t WHERE t.org_id=e.org_id AND t.execution_id=e.id AND t.automatic_action IS NOT NULL AND (${trial ?? null}::text IS NULL OR t.trial_id=${trial ?? null}) ORDER BY t.created_at,t.trial_id LIMIT 1) AS automatic_review_owner,s.preparation,s.prepared_image,e.status,COALESCE(s.reserved_bytes,0) AS output_reserved_bytes,COALESCE(s.reserved_operations,0) AS output_reserved_operations,e.cancel_requested_at IS NOT NULL AS cancelled,o.status='active' AS organization_live FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id JOIN malm.organizations o ON o.id=e.org_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${scope.org_id}::uuid AND e.evaluation_id=${scope.evaluation_id}::uuid AND e.id=${scope.execution_id}::uuid AND e.current_request_id=${scope.request_id}::uuid AND (r.request->>'action_revision')::int=${scope.action_revision} FOR UPDATE OF e`,
  );
  if (!result.rows.length) {
    throw stale();
  }
  const row = controllerActionWorkRowSchema.parse(result.rows[0]);
  // A new current request starts clean: the previous request's action is historical and
  // must not block or be recovered for this one. The controller owns this column, so it
  // clears it here instead of making the API role write controller state.
  if (row.controller_action && row.controller_action.scope.request_id !== scope.request_id) {
    await client.execute(
      sql`UPDATE malm.execution_states SET action=NULL,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND action->'scope'->>'request_id'<>${scope.request_id}`,
    );
    row.controller_action = null;
  }
  return row;
};

export const withControllerAction = <T>(
  pool: Database,
  value: Scope,
  work: (client: Transaction, row: WorkRow, action: Action, eligible: boolean) => Promise<T>,
) => {
  const scope = controllerActionClaimSchema.parse(value);
  return pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    const row = await lockControllerActionWork(client, scope);
    const action = row.controller_action;
    if (!action || !sameJson(action.scope, scope)) {
      throw stale();
    }
    return work(
      client,
      row,
      action,
      row.organization_live &&
        !row.cancelled &&
        action.state !== 'unknown' &&
        Date.parse(action.lease_expires_at) > Date.now(),
    );
  });
};

export const pendingControllerPreparations = async (pool: Database, controllerId: string) => {
  const candidates = await pool.execute(
    sql`SELECT * FROM malm.pending_controller_preparations(32)`,
  );
  const rows = await Promise.all(
    candidates.rows.map(async (candidate) => {
      const orgId = String(candidate['org_id']);
      const executionId = String(candidate['execution_id']);
      return pool.transaction(async (client) => {
        await scopeControllerConnections(client, orgId);
        return client.execute(sql`SELECT e.org_id,e.evaluation_id,e.id AS execution_id,r.id AS request_id,
        ${controllerId}::uuid AS controller_id,(r.request->>'action_revision')::int AS action_revision
        FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
        JOIN malm.organizations o ON o.id=e.org_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
        WHERE e.org_id=${orgId}::uuid AND e.id=${executionId}::uuid AND s.preparation IS NULL
          AND (s.action IS NULL OR s.action->'scope'->>'request_id'<>r.id::text)
          AND r.kind='submit' AND e.status IN ('queued','preparing') AND e.cancel_requested_at IS NULL AND o.status='active'`);
      });
    }),
  );
  return controllerActionClaimSchema.array().parse(rows.flatMap((result) => result.rows));
};

export const readControllerActionWork = (pool: Database, scope: Scope) =>
  withControllerAction(pool, scope, (_client, row, action, eligible) =>
    Promise.resolve({ ...row, controller_action: action, eligible }),
  );

// A report action's trial evidence is frozen once it is claimed. When a terminal execution's
// report has already recorded its failure (`unknown`), re-running it can only fail again, so it is
// settled. Only the terminal status is a safe test: any report error records `unknown` — including
// the stop signal on graceful restart — and a cancelled execution then moves to `stopping`, so a
// cancel-request clause would strand that execution in `stopping`. Live executions keep retrying.
export const pendingControllerActionRecoveries = async (
  pool: Database,
  controllerId: string,
  after?: string,
) => {
  const candidates = await pool.execute(sql`SELECT * FROM malm.pending_controller_action_recoveries(
    ${controllerId}::uuid, ${after ?? null}::uuid, 32)`);
  const rows = await Promise.all(
    candidates.rows.map(async (candidate) => {
      const orgId = String(candidate['org_id']);
      const executionId = String(candidate['execution_id']);
      return pool.transaction(async (client) => {
        await scopeControllerConnections(client, orgId);
        return client.execute(sql`SELECT s.action AS controller_action FROM malm.execution_states s
        JOIN malm.executions e ON e.org_id=s.org_id AND e.id=s.execution_id
        WHERE s.org_id=${orgId}::uuid AND s.execution_id=${executionId}::uuid AND s.action IS NOT NULL
          AND s.action->'scope'->>'request_id'=e.current_request_id::text
          AND s.action->'scope'->>'controller_id'=${controllerId} AND s.action->>'phase'<>'trials'
          AND s.action->>'state'<>'finished'
          AND NOT (s.action->>'phase'='report' AND s.action->>'state'='unknown' AND e.status IN ('completed','failed','cancelled'))`);
      });
    }),
  );
  return controllerExecutionActionSchema
    .array()
    .parse(rows.flatMap((result) => result.rows.map((row) => row['controller_action'])));
};

export const markControllerActionUncertain = (pool: Database, scope: Scope) =>
  withControllerAction(pool, scope, async (client, _row, action) => {
    if (action.state === 'finished' || action.state === 'unknown') {
      return;
    }
    const next = { ...action, state: 'unknown' as const };
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    await client.execute(
      sql`UPDATE malm.executions SET status=CASE WHEN cancel_requested_at IS NULL THEN 'unknown' ELSE 'stopping' END,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
  });

export const claimControllerPreparation = (
  pool: Database,
  value: Scope,
  artifact: string,
  resources: z.infer<typeof preparationOptionsSchema>['resources'],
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
      artifact_sha256: artifact,
      resources,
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
  fingerprint: string,
  credentialPolicy: readonly ControllerPreparationCredentialPolicy[] = [],
) =>
  withControllerAction(pool, scope, async (client, row, action, eligible) => {
    if (action.phase !== 'preparation' || row.preparation) {
      throw stale();
    }
    if (action.state !== 'claimed') {
      if (action.request_sha256 !== fingerprint) {
        throw stale();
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
      !(await controllerPreparationCredentialsLive(
        client,
        scope.org_id,
        row.config,
        credentialPolicy,
      ))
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
      request_sha256: fingerprint,
    });
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,launch_requested_at=CASE WHEN (${scope.action_revision}=1) THEN COALESCE(launch_requested_at,clock_timestamp()) ELSE launch_requested_at END,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    return true;
  });

export const renewControllerAction = (
  pool: Database,
  scope: Scope,
  credentialPolicy: readonly ControllerPreparationCredentialPolicy[] = [],
) =>
  withControllerAction(pool, scope, async (client, row, action, eligible) => {
    if (action.phase === 'saved' && action.state === 'unknown') {
      return row.organization_live && !row.cancelled;
    }
    if (
      !eligible ||
      (action.phase === 'preparation' &&
        !(await controllerPreparationCredentialsLive(
          client,
          scope.org_id,
          row.config,
          credentialPolicy,
        )))
    ) {
      return false;
    }
    const next = { ...action, lease_expires_at: new Date(Date.now() + 120000).toISOString() };
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    return true;
  });

const closeLockedControllerPreparation = async (
  client: Transaction,
  row: WorkRow,
  action: Action,
  stopped?: z.infer<typeof controllerPreparationClosureSchema>,
  expected?: { preparation_pod_namespace?: string },
  cause?: ControllerFailureCause,
) => {
  const scope = action.scope;
  if (
    action.phase !== 'preparation' ||
    row.preparation ||
    row.output_reserved_bytes ||
    row.output_reserved_operations
  ) {
    throw stale();
  }
  if (action.state === 'finished' && action.failure) {
    return action.failure === 'preparation_cancelled' ? 'cancelled' : 'failed';
  }
  const proof = stopped ? controllerPreparationClosureSchema.parse(stopped) : undefined;
  if (action.request_sha256 || proof?.protocol === 'controller_preparation_before_launch_v1') {
    const options = preparationOptionsFromRequest(
      controllerPreparationRequest(scope, row.config, row.input_manifest.sha256, action.resources),
    );
    const unit = 'malm-preparation-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
    const hostMatches = proof
      ? 'kind' in proof.host
        ? proof.host.name === controllerPreparationPodName(unit) &&
          Boolean(expected?.preparation_pod_namespace) &&
          proof.host.namespace === expected?.preparation_pod_namespace
        : proof.host.group === `/system.slice/${unit}.service`
      : false;
    if (
      !proof ||
      !sameJson(proof.scope, scope) ||
      proof.host.unit !== unit ||
      !hostMatches ||
      Math.abs(Date.now() - Date.parse(proof.host.observed_at)) > 60000 ||
      (proof.protocol !== 'controller_preparation_no_start_v1' &&
        proof.preparation.preparation_sha256 !== canonicalJson(toJsonValue(options)).hash) ||
      (proof.protocol === 'controller_preparation_before_launch_v1' &&
        (action.state !== 'unknown' ||
          proof.preparation.stopped.unit !==
            `malmprep${scope.execution_id.replaceAll('-', '')}e${String(scope.action_revision)}.slice` ||
          proof.artifact_sha256 !== action.artifact_sha256 ||
          proof.request_sha256 !== action.request_sha256))
    ) {
      throw new ApiError(
        409,
        'EXECUTION_PREPARATION_STOP_UNCERTAIN',
        'Preserve preparation until its original processes are confirmed stopped.',
      );
    }
  }
  const started = await client.execute(
    sql`SELECT 1 FROM malm.attempts WHERE execution_id=${scope.execution_id}::uuid AND org_id=${scope.org_id}::uuid AND controller_id IS NOT NULL LIMIT 1`,
  );
  if (started.rows.length) {
    throw stale();
  }
  const status = row.cancelled ? 'cancelled' : 'failed';
  const next = {
    ...action,
    state: 'finished' as const,
    failure:
      status === 'cancelled' ? ('preparation_cancelled' as const) : ('preparation_failed' as const),
    ...(status === 'failed' && cause ? { failure_cause: cause } : {}),
    ...(proof ? { stop_proof: proof } : {}),
  };
  await client.execute(
    sql`UPDATE malm.attempts SET status=${status},released_at=clock_timestamp(),updated_at=clock_timestamp() WHERE execution_id=${scope.execution_id}::uuid AND org_id=${scope.org_id}::uuid AND request_id=${scope.request_id}::uuid AND status='queued' AND controller_id IS NULL AND released_at IS NULL`,
  );
  await ensureControllerExecutionState(client, scope);
  await client.execute(
    sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
  );
  await client.execute(
    sql`UPDATE malm.executions SET status=${row.selection_manifest ? (row.cancelled ? 'stopping' : 'finalizing') : status},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
  );
  return status;
};

/** Never fabricate task evidence for a failed or cancelled preparation. */
export const failControllerPreparation = (
  pool: Database,
  scope: Scope,
  stopped?: z.infer<typeof controllerPreparationClosureSchema>,
  expected?: { preparation_pod_namespace?: string },
  cause?: ControllerFailureCause,
) =>
  withControllerAction(pool, scope, (client, row, action) =>
    closeLockedControllerPreparation(client, row, action, stopped, expected, cause),
  );

/** Accept only the original stopped build and fully read-back registry image. */
export const commitControllerPreparation = (
  pool: Database,
  scope: Scope,
  input: z.infer<typeof controllerPreparedImageSchema>,
  stopped: z.infer<typeof controllerPreparationStopSchema>,
  expected?: {
    preparation_pod_namespace?: string;
    preparation_pod_mode?: boolean;
    preparation_exit_code?: number | null;
  },
) =>
  withControllerAction(pool, scope, async (client, row, action) => {
    const saved = controllerPreparedImageSchema.parse(input);
    const output = saved.preparation;
    const exported = output.image_export;
    const options = preparationOptionsFromRequest(
      controllerPreparationRequest(scope, row.config, row.input_manifest.sha256, action.resources),
    );
    const registry = saved.registry;
    const proof = controllerPreparationStopSchema.parse(stopped);
    const unit = 'malm-preparation-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
    const candidate = {
      ...output.candidate,
      runtime: { ...output.candidate.runtime, image: registry.image },
    };
    if (row.prepared_image) {
      if (!sameJson(saved, row.prepared_image) || !sameJson(candidate, row.preparation)) {
        throw stale();
      }
      return candidate;
    }
    // The controller's configured runner, not the stop proof, selects the mode,
    // so a proof cannot pick its own mode. A pod receipt must also be the exact
    // tagged receipt sealed by the pod; the controller's exit observation and
    // UID-checked stop proof are the facts it did not author.
    if (expected?.preparation_pod_mode) {
      const podHostMatches =
        'kind' in proof.host &&
        proof.host.replacement_uid === undefined &&
        proof.host.unit === unit &&
        proof.host.name === controllerPreparationPodName(unit) &&
        Boolean(expected.preparation_pod_namespace) &&
        proof.host.namespace === expected.preparation_pod_namespace;
      const podStopped = output.stopped;
      if (
        action.phase !== 'preparation' ||
        !sameJson(proof.scope, scope) ||
        !podHostMatches ||
        Math.abs(Date.now() - Date.parse(proof.host.observed_at)) > 60000 ||
        !sameJson(proof.preparation, podStopped) ||
        podStopped.exit_code !== 0 ||
        podStopped.exit_code !== expected.preparation_exit_code ||
        !['requested', 'unknown'].includes(action.state) ||
        saved.artifact_sha256 !== action.artifact_sha256 ||
        !sameJson(exported.owner, options.owner) ||
        podStopped.preparation_sha256 !== canonicalJson(toJsonValue(options)).hash ||
        exported.candidate_sha256 !== canonicalJson(toJsonValue(output.candidate)).hash ||
        registry.digest !== exported.digest ||
        registry.image_id !== exported.image_id ||
        registry.archive_sha256 !== exported.archive_sha256 ||
        registry.platform !== exported.platform ||
        !registry.image.endsWith(`@${registry.digest}`) ||
        !registry.image.includes(`/malm/prepared/${scope.org_id}/${scope.evaluation_id}@`) ||
        registry.verified_bytes > exported.archive_bytes + 5 * 1024 ** 2 ||
        output.candidate.runtime.image_id !== exported.image_id ||
        output.candidate.runtime.platform !== exported.platform
      ) {
        throw new ApiError(
          409,
          'EXECUTION_PREPARATION_CONFLICT',
          'Portable preparation differs from its frozen action.',
        );
      }
      // The cancellation may have won the row lock after the controller's last read.
      if (row.cancelled) {
        await closeLockedControllerPreparation(client, row, action, proof, expected);
        return 'cancelled' as const;
      }
      const next = {
        ...action,
        phase: 'trials' as const,
        state: 'finished' as const,
        stop_proof: proof,
      };
      await ensureControllerExecutionState(client, scope);
      await client.execute(
        sql`UPDATE malm.execution_states SET preparation=${toJsonValue(candidate)}::jsonb,prepared_image=${toJsonValue(saved)}::jsonb,action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
      );
      await client.execute(
        sql`UPDATE malm.executions SET status=CASE WHEN status='unknown' THEN 'preparing' ELSE status END,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
      );
      return candidate;
    }
    throw new ApiError(
      409,
      'EXECUTION_PREPARATION_CONFLICT',
      'Portable preparation differs from its frozen action.',
    );
  });

/**
 * The newest accepted image of another execution of the same evaluation, built from
 * this execution's exact config, frozen inputs, builder artifact and resources.
 * The image's owner hashes are the content key, so a changed input never matches.
 */
const reusablePreparedImage = async (client: Transaction, row: WorkRow, action: Action) => {
  const result = await client.execute(
    sql`SELECT s.prepared_image,s.action FROM malm.execution_states s WHERE s.org_id=${row.org_id}::uuid AND s.execution_id<>${row.execution_id}::uuid AND s.prepared_image IS NOT NULL AND EXISTS (SELECT 1 FROM malm.executions e WHERE e.org_id=s.org_id AND e.id=s.execution_id AND e.evaluation_id=${row.evaluation_id}::uuid) ORDER BY s.updated_at DESC LIMIT 5`,
  );
  const configSha256 = canonicalJson(toJsonValue(row.config)).hash;
  for (const candidate of result.rows) {
    const saved = controllerPreparedImageSchema.safeParse(candidate['prepared_image']);
    const source = controllerExecutionActionSchema.safeParse(candidate['action']);
    if (
      saved.success &&
      source.success &&
      saved.data.artifact_sha256 === action.artifact_sha256 &&
      saved.data.preparation.image_export.owner.config_sha256 === configSha256 &&
      saved.data.preparation.image_export.owner.input_sha256 === row.input_manifest.sha256 &&
      sameJson(source.data.resources, action.resources)
    ) {
      return saved.data;
    }
  }
  return null;
};

/** Read-only lookup; the controller verifies the image in the registry before committing it. */
export const findReusableControllerPreparation = (pool: Database, scope: Scope) =>
  withControllerAction(pool, scope, (client, row, action, eligible) =>
    eligible && action.phase === 'preparation' && action.state === 'claimed' && !row.preparation
      ? reusablePreparedImage(client, row, action)
      : Promise.resolve(null),
  );

/** Adopt an already accepted image for this execution instead of building another. */
export const reuseControllerPreparation = (
  pool: Database,
  scope: Scope,
  input: z.infer<typeof controllerPreparedImageSchema>,
) =>
  withControllerAction(pool, scope, async (client, row, action, eligible) => {
    const saved = controllerPreparedImageSchema.parse(input);
    if (
      !eligible ||
      action.phase !== 'preparation' ||
      action.state !== 'claimed' ||
      row.preparation ||
      row.prepared_image ||
      !sameJson(saved, await reusablePreparedImage(client, row, action))
    ) {
      throw stale();
    }
    const candidate = {
      ...saved.preparation.candidate,
      runtime: { ...saved.preparation.candidate.runtime, image: saved.registry.image },
    };
    const next = { ...action, phase: 'trials' as const, state: 'finished' as const };
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET preparation=${toJsonValue(candidate)}::jsonb,prepared_image=${toJsonValue(saved)}::jsonb,action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    await client.execute(
      sql`UPDATE malm.executions SET status=CASE WHEN status='unknown' THEN 'preparing' ELSE status END,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
    );
  });
