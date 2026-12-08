import { and, eq, sql } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';
import type { ApiErrorCode } from '@malm/contracts';
import { executions } from '../../database/tables/executions.ts';
import { executionRequests } from '../../database/tables/execution-requests.ts';
import { executionStates } from '../../database/tables/execution-states.ts';
import { organizations } from '../../database/tables/organizations.ts';
import {
  admissionSelectionCountsSchema,
  admissionWorkRowSchema,
  reviewSourceStateRowsSchema,
  lockedAdmissionTrialsSchema,
  type LockedAdmissionTrial,
} from './admission.schema.ts';
import { refusal, type RefusalKey } from './accept.refusal.ts';
import type { AdmissionAction, AdmissionScope, AdmissionTrial } from './accept.types.ts';

/**
 * Read and lock the execution, its current request and controller state. Every
 * jsonb value parses on read through its column schema.
 */
export const readAdmissionWorkRow = async (
  client: Transaction,
  { org, evaluation, execution }: AdmissionScope,
) => {
  // Lock only the execution row: `FOR UPDATE OF` cannot name a schema-qualified
  // relation through the query builder, and locking the outer-joined state row is
  // both illegal and unnecessary.
  await client.execute(
    sql`SELECT 1 FROM malm.executions WHERE org_id=${org}::uuid AND evaluation_id=${evaluation}::uuid AND id=${execution}::uuid FOR UPDATE`,
  );
  const [row] = await client
    .select({
      org_id: executions.org_id,
      evaluation_id: executions.evaluation_id,
      execution_id: executions.id,
      status: executions.status,
      config: executions.config,
      selection: executions.selection,
      is_materialized: executions.is_materialized,
      current_request_id: executions.current_request_id,
      request: executionRequests.request,
      resources: executionRequests.resources,
      organization_live: sql<boolean>`${organizations.status}='active'`,
      action: executionStates.action,
      preparation: executionStates.preparation,
      prepared_image: executionStates.prepared_image,
      checkpoint: executionStates.checkpoint,
      result_head: executionStates.result_head,
      output_reserved: sql<boolean>`COALESCE(${executionStates.reserved_bytes},0)<>0 OR COALESCE(${executionStates.reserved_operations},0)<>0`,
      live_attempt: sql<boolean>`EXISTS(SELECT 1 FROM malm.attempts live
        WHERE live.org_id=${executions.org_id} AND live.execution_id=${executions.id}
          AND (live.released_at IS NULL OR live.capture->>'release_receipt_pending'='true'))`,
      saved_actions_held: sql<boolean>`EXISTS(SELECT 1 FROM malm.trial_actions held
        WHERE held.org_id=${executions.org_id} AND held.execution_id=${executions.id}
          AND (held.state IN ('queued','requested','unknown') OR held.automatic_action IS NOT NULL
            OR (held.reviewer->>'placement_requested'='true' AND held.reviewer->'release_proof'='null'::jsonb)))`,
      automatic_actions: sql<boolean>`EXISTS(SELECT 1 FROM malm.trial_actions automatic
        WHERE automatic.org_id=${executions.org_id} AND automatic.execution_id=${executions.id}
          AND automatic.automatic_action IS NOT NULL)`,
    })
    .from(executions)
    .innerJoin(
      executionRequests,
      and(
        eq(executionRequests.org_id, executions.org_id),
        eq(executionRequests.id, executions.current_request_id),
      ),
    )
    .innerJoin(organizations, eq(organizations.id, executions.org_id))
    .leftJoin(
      executionStates,
      and(
        eq(executionStates.org_id, executions.org_id),
        eq(executionStates.execution_id, executions.id),
      ),
    )
    .where(
      and(
        eq(executions.org_id, org),
        eq(executions.evaluation_id, evaluation),
        eq(executions.id, execution),
      ),
    );
  return row ? admissionWorkRowSchema.parse(row) : null;
};

/** A request id this execution already retired, so a replay cannot start new work. */
export const readPriorRequest = async (
  client: Transaction,
  { org, execution }: AdmissionScope,
  request: string,
) => {
  const [row] = await client
    .select({ request: executionRequests.request })
    .from(executionRequests)
    .where(
      and(
        eq(executionRequests.org_id, org),
        eq(executionRequests.execution_id, execution),
        eq(executionRequests.id, request),
      ),
    );
  return row?.request ?? null;
};

/** Lock the selected attempt rows so no later attempt or release races the allocation. */
export const lockAdmissionTrials = async (
  client: Transaction,
  { org, execution }: AdmissionScope,
  trials: readonly AdmissionTrial[],
): Promise<LockedAdmissionTrial[]> => {
  const result = await client.execute(
    sql`SELECT t.trial_id,t.attempt AS attempt,t.scenario_index,t.agent_index,t.repetition
      FROM malm.attempts t
      JOIN jsonb_to_recordset(${JSON.stringify(trials)}::jsonb) AS s(trial_id text,attempt int)
        ON s.trial_id=t.trial_id AND s.attempt=t.attempt
      WHERE t.org_id=${org}::uuid AND t.execution_id=${execution}::uuid
      ORDER BY t.trial_id,t.attempt FOR UPDATE OF t`,
  );
  return lockedAdmissionTrialsSchema.parse(result.rows);
};

/** Every selected attempt must be a released, acknowledged, current attempt. */
export const admissionSelectionInvalid = async (
  client: Transaction,
  input: {
    action: AdmissionAction;
    org: string;
    execution: string;
    status: string;
    trials: readonly AdmissionTrial[];
  },
  codes: Record<RefusalKey, ApiErrorCode>,
) => {
  const { action, status, trials } = input;
  const attemptAllowed =
    action === 'rerun'
      ? sql`(t.status IN ('completed','failed','cancelled') OR (t.status='unknown'
          AND t.retention_state='released' AND t.checkpoint IS NOT NULL
          AND t.capture->'verified'=t.checkpoint
          AND jsonb_typeof(t.capture->'stop_proof')='object'
          AND jsonb_typeof(t.capture->'release_proof')='object'
          AND t.capture->>'release_receipt_pending'='false'))`
      : status === 'unknown'
        ? sql`t.status='completed'`
        : sql`t.status IN ('completed','failed','cancelled')`;
  const redaction =
    action === 'rerun' ? sql`true` : sql`t.capture->'manifest'->'redaction_checked'='true'::jsonb`;
  // The deleted rerun function never read captures: a completed attempt is eligible
  // without one. Unknown attempts still need their verified release evidence.
  const evidence =
    action === 'rerun'
      ? sql`(t.status<>'unknown' OR (t.checkpoint IS NOT NULL AND t.capture->'verified'=t.checkpoint))`
      : sql`t.checkpoint IS NOT NULL AND t.capture->'verified'=t.checkpoint`;
  const result = await client.execute(
    sql`SELECT count(*) AS selected,
      count(*) FILTER (WHERE t.released_at IS NOT NULL AND ${attemptAllowed}
        AND ${evidence}
        AND ${redaction}
        AND ${action === 'rerun' ? sql`t.attempt<2147483647` : sql`true`}
        AND NOT EXISTS(SELECT 1 FROM malm.attempts newer
          WHERE newer.org_id=t.org_id AND newer.execution_id=t.execution_id
            AND newer.trial_id=t.trial_id AND newer.attempt>t.attempt)) AS valid
      FROM jsonb_to_recordset(${JSON.stringify(trials)}::jsonb) AS s(trial_id text,attempt int)
      JOIN malm.attempts t ON t.org_id=${input.org}::uuid AND t.execution_id=${input.execution}::uuid
        AND t.trial_id=s.trial_id AND t.attempt=s.attempt`,
  );
  const counts = admissionSelectionCountsSchema.parse(result.rows[0]);
  if (counts.selected !== trials.length || counts.valid !== trials.length) {
    throw refusal(codes, 'selection');
  }
};

/** Resolve the frozen judge source state for each selected attempt. */
export const readReviewSourceStates = async (
  client: Transaction,
  { org, execution }: AdmissionScope,
  trials: readonly AdmissionTrial[],
) => {
  const result = await client.execute(
    sql`SELECT a.trial_id,a.attempt AS attempt,
      coalesce((SELECT g.outcome->'judge_state' FROM malm.trial_actions g
        WHERE g.org_id=a.org_id AND g.execution_id=a.execution_id AND g.trial_id=a.trial_id
          AND g.attempt=a.attempt AND g.state='verified' AND g.outcome->'judge_state' IS NOT NULL
        ORDER BY g.committed_at DESC NULLS LAST,g.created_at DESC LIMIT 1),
        a.capture->'manifest'->'attempts'->0->'judge_state') AS source_state
      FROM malm.attempts a
      JOIN jsonb_to_recordset(${JSON.stringify(trials)}::jsonb) AS s(trial_id text,attempt int)
        ON s.trial_id=a.trial_id AND s.attempt=a.attempt
      WHERE a.org_id=${org}::uuid AND a.execution_id=${execution}::uuid
      ORDER BY a.trial_id`,
  );
  return reviewSourceStateRowsSchema.parse(result.rows);
};
