import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../database/connection.ts';
import {
  controllerClaimSchema,
  controllerScopeSchema,
  trialForId,
  trialOrdinal,
  trialMatrixSize,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import type { z } from 'zod';
import { withControllerAttempt } from './ownership.ts';
import { scopeControllerConnections } from './credential-gates.ts';
import { controllerWorkRowSchema } from './work.schema.ts';

type SelectionRow = Pick<
  z.infer<typeof controllerWorkRowSchema>,
  'config' | 'selection' | 'selection_manifest' | 'work_request'
>;
type AttemptScope = Pick<ControllerScope, 'execution_id' | 'trial_id' | 'attempt'>;

const sameAttempt = (scope: AttemptScope) => (trial: { trial_id: string; attempt: number }) =>
  trial.trial_id === scope.trial_id && trial.attempt === scope.attempt;

const listedTrial = (row: SelectionRow, scope: AttemptScope) => {
  const selected = row.selection.find(sameAttempt(scope));
  if (!selected) {
    throw new Error('Owned attempt differs from the frozen selection.');
  }
  return selected;
};

const actionAllowsAttempt = (
  request: SelectionRow['work_request'],
  scope: AttemptScope,
  allocated: object | undefined,
) =>
  (request.action === 'execute' && scope.attempt === 1) ||
  (request.action === 'rerun' && allocated !== undefined);

const manifestAllowsTrial = (
  config: SelectionRow['config'],
  manifest: NonNullable<SelectionRow['selection_manifest']>,
  ordinal: number | undefined,
) =>
  ordinal !== undefined &&
  manifest.config_sha256 === canonicalJson(toJsonValue(config)).hash &&
  manifest.matrix_size === trialMatrixSize(config) &&
  (!manifest.ordinals || manifest.ordinals.includes(ordinal));

/** Resolve exactly one selected attempt without expanding the execution matrix. */
export const selectedControllerTrial = (row: SelectionRow, scope: AttemptScope) => {
  const manifest = row.selection_manifest;
  if (!manifest) {
    return listedTrial(row, scope);
  }
  const ordinal = trialOrdinal(row.config, scope.trial_id);
  const allocated =
    row.work_request.action === 'rerun'
      ? row.work_request.rerun_trials.find(sameAttempt(scope))
      : undefined;
  if (
    !actionAllowsAttempt(row.work_request, scope, allocated) ||
    !manifestAllowsTrial(row.config, manifest, ordinal)
  ) {
    throw new Error('Owned attempt differs from the sealed selection.');
  }
  const trial = trialForId(scope.execution_id, row.config, scope.trial_id);
  if (!trial) {
    throw new Error('Owned trial is outside the frozen matrix.');
  }
  const { trial_id, scenario_id, coding_agent_index, repetition } = trial;
  const selected = {
    trial_id,
    scenario_id,
    coding_agent_index,
    repetition,
    attempt: scope.attempt,
  };
  if (
    allocated &&
    canonicalJson(toJsonValue(allocated)).hash !== canonicalJson(toJsonValue(selected)).hash
  ) {
    throw new Error('Allocated rerun differs from its frozen trial identity.');
  }
  return selected;
};

/** Read a bounded pending page; ownership is still acquired in a separate short transaction. */
export const pendingControllerAttempts = async (
  pool: Database,
  controllerId: string,
  { executionId, perExecution = 1 }: { executionId?: string; perExecution?: number } = {},
) => {
  const candidates =
    await pool.execute(sql`SELECT * FROM malm.pending_controller_attempt_executions(
    ${executionId ?? null}::uuid, ${perExecution}, 32)`);
  const claims = await Promise.all(
    candidates.rows.map(async (candidate) => {
      const orgId = String(candidate['org_id']);
      const candidateExecutionId = String(candidate['execution_id']);
      return pool.transaction(async (client) => {
        await scopeControllerConnections(client, orgId);
        const rows =
          await client.execute(sql`SELECT a.org_id,a.execution_id,a.trial_id,a.attempt AS attempt,a.request_id,
        ${controllerId}::uuid AS controller_id FROM malm.executions e
        JOIN malm.organizations o ON o.id=e.org_id
        LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
        CROSS JOIN LATERAL (SELECT * FROM malm.attempts t WHERE t.execution_id=e.id AND t.org_id=e.org_id
          AND t.request_id=e.current_request_id AND t.status='queued' AND t.controller_id IS NULL
          AND t.released_at IS NULL ORDER BY t.scenario_index,t.agent_index,t.repetition,t.trial_id
          LIMIT ${perExecution}) a
        WHERE e.org_id=${orgId}::uuid AND e.id=${candidateExecutionId}::uuid AND e.is_materialized
          AND s.preparation IS NOT NULL AND e.cancel_requested_at IS NULL
          AND e.status IN ('queued','preparing','running') AND o.status='active'`);
        return rows.rows;
      });
    }),
  );
  return controllerClaimSchema.array().parse(claims.flat());
};

const controllerWork = async (client: Transaction, scope: ControllerScope) => {
  const result = await client.execute(
    sql`SELECT e.evaluation_id,e.inputs AS input_manifest,s.prepared_image,e.config AS config,s.preparation AS candidate,e.selection->'trials' AS selection,e.selection->'manifest' AS selection_manifest,e.uses_claude_plan AS plan_auth,e.uses_chatgpt_plan AS chatgpt_plan,r.resources AS resources,r.request AS work_request FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.id=${scope.execution_id}::uuid AND e.org_id=${scope.org_id}::uuid`,
  );
  const row = controllerWorkRowSchema.parse(result.rows[0]);
  if (row.prepared_image) {
    const saved = row.prepared_image;
    const original = saved.preparation.candidate;
    const expected = {
      ...original,
      runtime: { ...original.runtime, image: saved.registry.image },
    };
    if (
      canonicalJson(toJsonValue(expected)).hash !==
        canonicalJson(toJsonValue(row.candidate)).hash ||
      saved.preparation.image_export.owner.config_sha256 !==
        canonicalJson(toJsonValue(row.config)).hash ||
      saved.preparation.image_export.owner.input_sha256 !== row.input_manifest.sha256
    ) {
      throw new ApiError(
        409,
        'EXECUTION_PREPARATION_CONFLICT',
        'Frozen portable runtime differs from its accepted image.',
      );
    }
  }
  const selected = selectedControllerTrial(row, scope);
  return {
    evaluation_id: row.evaluation_id,
    input_manifest: row.input_manifest,
    prepared_image: row.prepared_image,
    config: row.config,
    candidate: row.candidate,
    plan_auth: row.plan_auth,
    chatgpt_plan: row.chatgpt_plan,
    resources: row.resources,
    attempt: {
      ...selected,
      execution_id: scope.execution_id,
      status: 'queued' as const,
    },
  };
};

export const readControllerWork = (pool: Database, scope: ControllerScope) =>
  withControllerAttempt(pool, scope, async (client, _row, startable) => {
    if (!startable) {
      throw new ApiError(
        409,
        'ATTEMPT_NOT_STARTABLE',
        'Trial cannot start under its current ownership or policy.',
      );
    }
    return controllerWork(client, scope);
  });

/**
 * Read the same frozen work after the committed release. `withControllerAttempt`
 * refuses a released attempt, so this read-only variant validates the frozen
 * selection only; the caller has already established release authority through
 * `readTrialReleaseReceipt` and nothing here authorizes new work.
 */
export const readReleasedControllerWork = async (pool: Database, value: ControllerScope) => {
  const scope = controllerScopeSchema.parse(value);
  return pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    return controllerWork(client, scope);
  });
};

const recoveryCursor = (after?: AttemptScope) => ({
  execution_id: after?.execution_id ?? null,
  trial_id: after?.trial_id ?? null,
  attempt: after?.attempt ?? null,
});

/** Observe retained work and unfinished release receipts; never return them as new tasks. */
export const pendingControllerRecoveries = async (
  pool: Database,
  controllerId: string,
  after?: AttemptScope,
) => {
  const cursor = recoveryCursor(after);
  const candidates =
    await pool.execute(sql`SELECT * FROM malm.pending_controller_recovery_executions(
    ${controllerId}::uuid, ${cursor.execution_id}::uuid, ${cursor.trial_id}::text,
    ${cursor.attempt}::integer, 32)`);
  const scopes: z.infer<typeof controllerScopeSchema>[] = [];
  for (const candidate of candidates.rows) {
    if (scopes.length >= 32) {
      break;
    }
    const orgId = String(candidate['org_id']);
    const executionId = String(candidate['execution_id']);
    const rows = await pool.transaction(async (client) => {
      await scopeControllerConnections(client, orgId);
      return client.execute(sql`SELECT org_id,execution_id,trial_id,attempt AS attempt,request_id,controller_id,controller_epoch
        FROM malm.attempts WHERE org_id=${orgId}::uuid AND execution_id=${executionId}::uuid
          AND controller_id=${controllerId}::uuid
          AND (released_at IS NULL OR capture->>'release_receipt_pending'='true')
          AND (${cursor.execution_id}::uuid IS NULL OR
            (execution_id,trial_id,attempt)>(${cursor.execution_id}::uuid,${cursor.trial_id}::text,${cursor.attempt}::int))
        ORDER BY execution_id,trial_id,attempt LIMIT ${32 - scopes.length}`);
    });
    scopes.push(...controllerScopeSchema.array().parse(rows.rows));
  }
  return scopes;
};
