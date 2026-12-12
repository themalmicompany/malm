import { createTaskEnforcement, preparationTimeoutSeconds } from '@malm/eval-contracts';
import { definitionRowSchema } from './records.schema.ts';
import { evaluations } from '../database/tables/evaluations.ts';
import { and, eq, sql } from 'drizzle-orm';

import { ApiError } from '@malm/contracts';
import {
  sealTrialSelection,
  trialSelectionBatch,
  type executionSelectionSchema,
} from '@malm/eval-contracts';
import {
  requireSupportedProfile,
  executionResourcesFor,
  executionCredentialReadiness,
  modelAccessBlockers,
} from './admission.ts';
import type { executionParamsSchema } from './records.schema.ts';

import type { Actor, Organization } from '@malm/contracts';
import type { Transaction } from '../../database/connection.ts';
import type { z } from 'zod';
import { readKubernetesStatus } from './history/status-read.ts';
import { readTrialProgress } from './history/trials.ts';
import { executionRowProjection, parseExecutionRow, readExecutionRow } from './records.ts';

export const cancelExecution = async (
  client: Transaction,
  org: Organization,
  context: { actor: Actor; params: z.infer<typeof executionParamsSchema> },
) => {
  const { actor, params } = context;

  const result = await client.execute(
    sql`SELECT ${executionRowProjection},r.id AS current_request_id,
      (EXISTS(SELECT 1 FROM malm.attempts held
        WHERE held.org_id=e.org_id AND held.execution_id=e.id
          AND held.controller_id IS NOT NULL AND held.released_at IS NULL)
       OR (e.status<>'queued' AND jsonb_typeof(e.selection->'manifest') = 'object' AND s.action IS NULL)
       OR (s.action IS NOT NULL
         AND NOT (s.action->>'phase'='report' AND s.action->>'state'='finished'))) AS held
      FROM malm.executions e
      JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
      LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
      WHERE e.org_id=${org.id}::uuid AND e.evaluation_id=${params.evaluationId}::uuid
        AND e.id=${params.executionId}::uuid
      FOR UPDATE OF e`,
  );
  const row = result.rows[0];
  if (!row) {
    throw new ApiError(404, 'NOT_FOUND', 'Execution not found.');
  }
  const current = parseExecutionRow(row);
  if (['completed', 'failed', 'cancelled'].includes(current.status)) {
    return current;
  }
  await client.execute(
    sql`UPDATE malm.attempts SET status='cancelled',released_at=clock_timestamp(),
      updated_at=clock_timestamp()
      WHERE org_id=${org.id}::uuid AND execution_id=${current.id}::uuid
        AND request_id=${row['current_request_id']}::uuid
        AND controller_id IS NULL AND released_at IS NULL AND status='queued'`,
  );
  await client.execute(
    sql`UPDATE malm.executions SET
      status=CASE WHEN ${row['held']} THEN 'stopping' ELSE 'cancelled' END,
      cancel_requested_at=COALESCE(cancel_requested_at,clock_timestamp()),
      cancel_requested_by_kind=COALESCE(cancel_requested_by_kind,${actor.kind}),
      cancel_requested_by_id=COALESCE(cancel_requested_by_id,${actor.id}),
      updated_at=clock_timestamp()
      WHERE org_id=${org.id}::uuid AND id=${current.id}::uuid`,
  );
  const updated = await readExecutionRow(client, org.id, params.evaluationId, params.executionId);
  if (!updated) {
    throw new ApiError(404, 'NOT_FOUND', 'Execution not found.');
  }
  return updated;
};

export const readExecution = async (
  client: Transaction,
  org: Organization,
  context: {
    params: z.infer<typeof executionParamsSchema>;
    includeWait?: boolean;
    includeStatus?: boolean;
  },
) => {
  const { params } = context;

  const execution = await readExecutionRow(client, org.id, params.evaluationId, params.executionId);
  if (!execution) {
    throw new ApiError(404, 'NOT_FOUND', 'Execution not found.');
  }
  return {
    ...execution,
    progress: await readTrialProgress(client, org.id, params.evaluationId, params.executionId, {
      wait: context.includeWait === true,
    }),
    ...(context.includeStatus
      ? {
          kubernetes_status: await readKubernetesStatus(client, {
            org: org.id,
            evaluation: params.evaluationId,
            execution,
          }),
        }
      : {}),
  };
};

const readEvaluationDefinition = async (
  client: Transaction,
  org: Organization,
  evaluationId: string,
) => {
  const result = await client
    .select({
      config: evaluations.config,
      revision: evaluations.revision,
      input_manifest: evaluations.inputs,
    })
    .from(evaluations)
    .where(and(eq(evaluations.org_id, org.id), eq(evaluations.id, evaluationId)));
  if (!result.length) {
    throw new ApiError(404, 'NOT_FOUND', 'Evaluation not found.');
  }
  return definitionRowSchema.parse(result[0]);
};

const sealPreviewSelection = (
  config: Parameters<typeof sealTrialSelection>[0],
  trials: Parameters<typeof sealTrialSelection>[1],
) => {
  try {
    return sealTrialSelection(config, trials);
  } catch {
    throw new ApiError(
      400,
      'EXECUTION_SELECTION_INVALID',
      'Select unique trials from the saved evaluation within its metadata allowance.',
    );
  }
};

type PreviewBlocker = { code: string; message: string };

/** Runs one admission check; an ApiError becomes a preview blocker instead of failing the preview. */
const recordApiErrorBlocker = <T>(blockers: PreviewBlocker[], check: () => T): T | null => {
  try {
    return check();
  } catch (error) {
    if (!(error instanceof ApiError)) {
      throw error;
    }
    blockers.push({ code: error.code, message: error.message });
    return null;
  }
};

export const previewExecution = async (
  client: Transaction,
  org: Organization,
  context: {
    body: z.infer<typeof executionSelectionSchema>;
    evaluationId: string;
    executionModels?: readonly string[];
  },
) => {
  const { body, evaluationId } = context;

  const row = await readEvaluationDefinition(client, org, evaluationId);
  const selection = sealPreviewSelection(row.config, body.trials);
  const trials = trialSelectionBatch('preview', row.config, selection, 0, 64).map(
    ({ trial_id, scenario_id, coding_agent_index, repetition, attempt }) => ({
      trial_id,
      scenario_id,
      coding_agent_index,
      repetition,
      attempt,
    }),
  );
  const trialCount = selection.count;
  const blockers: PreviewBlocker[] = [...modelAccessBlockers(context.executionModels, row.config)];
  recordApiErrorBlocker(blockers, () => {
    requireSupportedProfile(row.config);
  });
  const inputsReady = row.input_manifest?.revision === row.revision;
  if (!inputsReady) {
    blockers.push({
      code: 'EVALUATION_INPUTS_STALE',
      message: 'Seal inputs for the current revision with eval setup.',
    });
  }
  const readiness = await executionCredentialReadiness(client, row.config);
  const { credentials } = readiness;
  blockers.push(...readiness.blockers);
  const resources = executionResourcesFor(row.config, trialCount);
  const taskEnforcement = recordApiErrorBlocker(blockers, () =>
    createTaskEnforcement({ ...resources, concurrency: 1 }),
  );
  return {
    revision: row.revision,
    trials,
    inputs_ready: inputsReady,
    requested_concurrency: row.config.settings.concurrency,
    resources,
    trial_count: trialCount,
    selection_manifest: selection,
    effective_concurrency: resources.concurrency,
    task_enforcement: taskEnforcement,
    preparation_timeout_seconds: preparationTimeoutSeconds,
    blockers,
    credentials,
    gateway_models: context.executionModels ? [...context.executionModels] : null,
    model_access: 'not_checked' as const,
    provider_balance: 'not_checked' as const,
    capacity_reserved: false as const,
  };
};
