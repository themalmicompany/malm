import { and, DrizzleQueryError, eq, sql } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';
import { ApiError, type Actor, type ApiErrorCode } from '@malm/contracts';
import {
  executionResourcesSchema,
  workRequestSchema,
  type executionGradeRequestSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { v7 as randomUUID } from 'uuid';
import { executions } from '../../database/tables/executions.ts';
import { executionRequests } from '../../database/tables/execution-requests.ts';
import { executionStates } from '../../database/tables/execution-states.ts';
import { organizations } from '../../database/tables/organizations.ts';
import type { savedAdmissionOutcomeSchema } from './saved.schema.ts';
import {
  admissionRequestSchema,
  admissionSelectionCountsSchema,
  admissionTrialsSchema,
  admissionWorkRowSchema,
  reviewSourceStateRowsSchema,
  lockedAdmissionTrialsSchema,
  postgresErrorSchema,
  type AdmissionWorkRow,
  type LockedAdmissionTrial,
} from './admission.schema.ts';

export type SavedAction = 'grade' | 'render' | 'judge';
export type AdmissionAction = SavedAction | 'rerun';
export type AdmissionOutcome = z.infer<typeof savedAdmissionOutcomeSchema>['outcome'];
export type AdmissionRequest = z.infer<typeof executionGradeRequestSchema>;
export type AdmissionTrial = AdmissionRequest['trials'][number];
export type AdmissionDecisionRow = Pick<
  AdmissionWorkRow,
  | 'status'
  | 'selection'
  | 'is_materialized'
  | 'request'
  | 'organization_live'
  | 'action'
  | 'checkpoint'
  | 'result_head'
  | 'output_reserved'
  | 'live_attempt'
  | 'saved_actions_held'
  | 'automatic_actions'
> & {
  /** Presence is all the rerun guard reads; the stored shapes stay validated on read. */
  preparation: unknown;
  prepared_image: unknown;
};

type RefusalKey = 'input' | 'selection' | 'conflict' | 'stale' | 'held' | 'denied' | 'missing';

const savedCodes = {
  input: 'EXECUTION_ACTION_INPUT_INVALID',
  selection: 'EXECUTION_ACTION_SELECTION_INVALID',
  conflict: 'EXECUTION_REQUEST_CONFLICT',
  stale: 'EXECUTION_BASELINE_STALE',
  held: 'EXECUTION_ACTION_HELD',
  denied: 'EXECUTION_ORG_DENIED',
  missing: 'EXECUTION_NOT_FOUND',
} as const satisfies Record<RefusalKey, ApiErrorCode>;
const rerunCodes = {
  input: 'EXECUTION_RERUN_INPUT_INVALID',
  selection: 'EXECUTION_RERUN_SELECTION_INVALID',
  conflict: 'EXECUTION_RERUN_REQUEST_CONFLICT',
  stale: 'EXECUTION_RERUN_BASELINE_STALE',
  held: 'EXECUTION_RERUN_ACTION_HELD',
  denied: 'EXECUTION_RERUN_ORG_DENIED',
  missing: 'EXECUTION_RERUN_NOT_FOUND',
} as const satisfies Record<RefusalKey, ApiErrorCode>;

const refusal = (codes: Record<RefusalKey, ApiErrorCode>, key: RefusalKey) =>
  new ApiError(
    key === 'missing' || key === 'denied' ? 404 : 409,
    codes[key],
    'The saved action was not admitted. Read the current acknowledged parent before retrying.',
  );

const isUniqueViolation = (error: unknown) => {
  const cause = error instanceof DrizzleQueryError ? error.cause : error;
  const parsed = postgresErrorSchema.safeParse(cause);
  return parsed.success && parsed.data.code === '23505';
};

/** The request fields the guards accept; the route already parsed and hashed them. */
export const admissionInputInvalid = (
  input: {
    request_id: string;
    request_hash: string;
    baseline_sha256: string;
    action_revision: number;
    requested_by: Actor;
  },
  codes: Record<RefusalKey, ApiErrorCode>,
) => (admissionRequestSchema.safeParse(input).success ? null : refusal(codes, 'input'));

/**
 * Render admits no target; grade and review admit at least one trial; every
 * entry names exactly one trial id and attempt, and no trial repeats.
 */
export const selectionShapeInvalid = (action: AdmissionAction, trials: readonly unknown[]) => {
  const codes = action === 'rerun' ? rerunCodes : savedCodes;
  if (action === 'render' && trials.length !== 0) {
    return refusal(codes, 'selection');
  }
  if (action !== 'render' && trials.length < 1) {
    return refusal(codes, 'selection');
  }
  const parsed = admissionTrialsSchema.safeParse(trials);
  if (
    !parsed.success ||
    new Set(parsed.data.map((trial) => trial.trial_id)).size !== parsed.data.length
  ) {
    return refusal(codes, 'selection');
  }
  return null;
};

const terminal = new Set(['completed', 'failed', 'cancelled']);
const sameCheckpoint = (
  left: z.infer<typeof admissionWorkRowSchema>['checkpoint'],
  right: z.infer<typeof admissionWorkRowSchema>['checkpoint'],
) =>
  left !== null &&
  right !== null &&
  left.key === right.key &&
  left.bytes === right.bytes &&
  left.sha256 === right.sha256;

/**
 * The rejecting guards, in the order the deleted database functions ran them.
 * Returns `accepted`, `current` or `retired`, or throws the caller's refusal.
 */
export const admissionDecision = (input: {
  action: AdmissionAction;
  request_id: string;
  request_hash: string;
  action_revision: number;
  baseline_sha256: string;
  row: AdmissionDecisionRow;
  prior_request: z.infer<typeof workRequestSchema> | null;
}): AdmissionOutcome => {
  const { action, row, prior_request: prior } = input;
  const codes = action === 'rerun' ? rerunCodes : savedCodes;
  if (!row.organization_live) {
    throw refusal(codes, 'denied');
  }
  if (row.request.request_id === input.request_id) {
    if (row.request.action === action && row.request.request_hash === input.request_hash) {
      return 'current';
    }
    throw refusal(codes, 'conflict');
  }
  if (prior) {
    if (prior.action === action && prior.request_hash === input.request_hash) {
      return 'retired';
    }
    throw refusal(codes, 'conflict');
  }
  const head = row.result_head;
  const reportAction = row.action;
  const baselineCurrent =
    head !== null &&
    head.request_id === row.request.request_id &&
    head.manifest_sha256 === input.baseline_sha256 &&
    row.checkpoint !== null &&
    sameCheckpoint(head.checkpoint, row.checkpoint) &&
    reportAction?.phase === 'report' &&
    reportAction.state === 'finished' &&
    reportAction.report?.final_checkpoint !== null &&
    reportAction.report?.final_checkpoint !== undefined &&
    sameCheckpoint(reportAction.report.final_checkpoint, row.checkpoint);
  if (!baselineCurrent || row.request.action_revision !== input.action_revision) {
    throw refusal(codes, 'stale');
  }
  // The deleted `malm.accept_controller_rerun` held a rerun on the execution's live attempts,
  // not on saved actions: its guard never read `malm.controller_saved_trials`. Keep that
  // behavior, so a queued grade or review does not block an explicit rerun.
  const held =
    action === 'rerun'
      ? !['completed', 'failed', 'cancelled', 'unknown'].includes(row.status) ||
        row.selection.manifest === null ||
        !row.is_materialized ||
        row.preparation === null ||
        row.prepared_image === null ||
        row.output_reserved ||
        row.live_attempt
      : !(terminal.has(row.status) || (row.status === 'unknown' && action === 'judge')) ||
        (row.status === 'unknown' && row.automatic_actions) ||
        row.selection.manifest === null ||
        (action !== 'render' && !row.is_materialized) ||
        row.output_reserved ||
        row.live_attempt ||
        row.saved_actions_held;
  if (held) {
    throw refusal(codes, 'held');
  }
  return 'accepted';
};

/**
 * Read and lock the execution, its current request and controller state. Every
 * jsonb value parses on read through its column schema.
 */
export const readAdmissionWorkRow = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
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
  org: string,
  execution: string,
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
  org: string,
  execution: string,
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
  org: string,
  execution: string,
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

const savedResources = (action: SavedAction, selected: number) =>
  executionResourcesSchema.parse({
    concurrency: 1,
    cpu_millis: action === 'judge' ? 2500 : 500,
    memory_mib: action === 'judge' ? 2816 : 768,
    disk_mib: action === 'render' ? 128 : 256 * selected,
    pids: action === 'judge' ? 256 : 192,
    timeout_seconds: 0,
    model_calls: 0,
    model_tokens: 0,
  });

type SavedAllocation = {
  trial_id: string;
  attempt: number;
  grade_id: string;
  created_at: string;
  source_state?: { path: string; sha256: string };
};

/**
 * Accept one saved action or rerun inside the caller's transaction. The guards
 * mirror the deleted `malm.accept_controller_saved` / `malm.accept_controller_rerun`
 * functions; the writes create the request row and the trial work it allocates.
 */
export const acceptControllerAction = async (
  client: Transaction,
  input: {
    action: AdmissionAction;
    org: string;
    evaluation: string;
    execution: string;
    body: AdmissionRequest;
    hash: string;
    actor: Actor;
    traceparent?: string | undefined;
  },
): Promise<AdmissionOutcome> => {
  const { action, org, evaluation, execution, body, hash, actor, traceparent } = input;
  const codes = action === 'rerun' ? rerunCodes : savedCodes;
  const invalidInput = admissionInputInvalid(
    {
      request_id: body.request_id,
      request_hash: hash,
      baseline_sha256: body.baseline_sha256,
      action_revision: body.expected_revision,
      requested_by: actor,
    },
    codes,
  );
  if (invalidInput) {
    throw invalidInput;
  }
  const invalidSelection = selectionShapeInvalid(action, body.trials);
  if (invalidSelection) {
    throw invalidSelection;
  }
  const row = await readAdmissionWorkRow(client, org, evaluation, execution);
  if (!row) {
    throw refusal(codes, 'missing');
  }
  const prior =
    row.request.request_id === body.request_id
      ? null
      : await readPriorRequest(client, org, execution, body.request_id);
  const outcome = admissionDecision({
    action,
    request_id: body.request_id,
    request_hash: hash,
    action_revision: body.expected_revision,
    baseline_sha256: body.baseline_sha256,
    row,
    prior_request: prior,
  });
  if (outcome !== 'accepted') {
    return outcome;
  }
  const locked = await lockAdmissionTrials(client, org, execution, body.trials);
  await admissionSelectionInvalid(
    client,
    { action, org, execution, status: row.status, trials: body.trials },
    codes,
  );
  const requestedAt = new Date().toISOString();
  const baseline = { manifest_sha256: body.baseline_sha256, checkpoint: row.checkpoint };
  let work: z.infer<typeof workRequestSchema>;
  let resources: z.infer<typeof executionResourcesSchema>;
  let kind: 'grade' | 'review' | 'render' | 'rerun';
  let savedAllocations: SavedAllocation[] = [];
  if (action === 'rerun') {
    const allocated = body.trials.map((trial) => {
      const attempt = locked.find(
        (candidate) => candidate.trial_id === trial.trial_id && candidate.attempt === trial.attempt,
      );
      const scenarioId = row.config.scenarios[attempt?.scenario_index ?? -1]?.id;
      if (!attempt || !scenarioId) {
        throw refusal(codes, 'selection');
      }
      return {
        trial_id: trial.trial_id,
        attempt: trial.attempt + 1,
        scenario_id: scenarioId,
        coding_agent_index: attempt.agent_index,
        repetition: attempt.repetition,
      };
    });
    resources = executionResourcesSchema.parse({
      ...row.resources,
      concurrency: Math.min(row.config.settings.concurrency, body.trials.length),
      timeout_seconds: 0,
      model_calls: 0,
      model_tokens: 0,
    });
    work = workRequestSchema.parse({
      request_id: body.request_id,
      request_hash: hash,
      action: 'rerun',
      action_revision: body.expected_revision + 1,
      state: 'queued',
      requested_by: actor,
      requested_at: requestedAt,
      baseline,
      ...(traceparent ? { traceparent } : {}),
      rerun_trials: allocated,
    });
    kind = 'rerun';
  } else {
    const sources =
      action === 'judge'
        ? new Map(
            (await readReviewSourceStates(client, org, execution, body.trials)).map((source) => [
              `${source.trial_id}:${String(source.attempt)}`,
              source.source_state,
            ]),
          )
        : new Map<string, { path: string; sha256: string } | null>();
    const allocated: SavedAllocation[] = body.trials.map((trial) => {
      const sourceState = sources.get(`${trial.trial_id}:${String(trial.attempt)}`);
      if (action === 'judge' && !sourceState) {
        throw refusal(codes, 'selection');
      }
      return {
        trial_id: trial.trial_id,
        attempt: trial.attempt,
        grade_id: randomUUID(),
        created_at: requestedAt,
        ...(sourceState ? { source_state: sourceState } : {}),
      };
    });
    savedAllocations = allocated;
    resources = savedResources(action, body.trials.length);
    work = workRequestSchema.parse({
      request_id: body.request_id,
      request_hash: hash,
      action,
      action_revision: body.expected_revision + 1,
      state: 'queued',
      requested_by: actor,
      requested_at: requestedAt,
      baseline,
      ...(traceparent ? { traceparent } : {}),
      grading_revisions: allocated.map(({ grade_id, ...revision }) => ({
        ...revision,
        grade_id: grade_id,
      })),
    });
    kind = action === 'judge' ? 'review' : action;
  }
  await client.execute(
    sql`UPDATE malm.execution_requests SET superseded_at=clock_timestamp()
      WHERE org_id=${org}::uuid AND execution_id=${execution}::uuid
        AND id=${row.current_request_id}::uuid AND superseded_at IS NULL`,
  );
  try {
    await client.execute(
      sql`INSERT INTO malm.execution_requests
        (id,execution_id,org_id,kind,request,resources,request_sha256)
        VALUES (${body.request_id}::uuid,${execution}::uuid,${org}::uuid,${kind},
          ${JSON.stringify(work)}::jsonb,${JSON.stringify(resources)}::jsonb,${hash})`,
    );
  } catch (error) {
    // The (org_id, id) key belongs to another execution in this organization.
    if (isUniqueViolation(error)) {
      throw refusal(codes, 'conflict');
    }
    throw error;
  }
  await client.execute(
    sql`UPDATE malm.executions SET status='queued',current_request_id=${body.request_id}::uuid,
      cancel_requested_at=NULL,cancel_requested_by_kind=NULL,cancel_requested_by_id=NULL,
      updated_at=clock_timestamp()
      WHERE org_id=${org}::uuid AND id=${execution}::uuid`,
  );
  if (action === 'rerun') {
    await client.execute(
      sql`INSERT INTO malm.attempts
        (org_id,execution_id,trial_id,attempt,request_id,request_sha256,
         scenario_index,agent_index,repetition,status,model_budget)
        SELECT a.org_id,a.execution_id,a.trial_id,a.attempt+1,${body.request_id}::uuid,${hash},
          a.scenario_index,a.agent_index,a.repetition,'queued','{"calls":0,"tokens":0}'::jsonb
        FROM malm.attempts a
        JOIN jsonb_to_recordset(${JSON.stringify(body.trials)}::jsonb) AS s(trial_id text,attempt int)
          ON s.trial_id=a.trial_id AND s.attempt=a.attempt
        WHERE a.org_id=${org}::uuid AND a.execution_id=${execution}::uuid`,
    );
  } else {
    await client.execute(
      sql`INSERT INTO malm.trial_actions
        (org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,
         baseline_checkpoint,model_budget,created_at)
        SELECT t.org_id,t.execution_id,${body.request_id}::uuid,t.trial_id,t.attempt,${kind},
          a.grade_id::uuid,t.checkpoint,
          (SELECT g.checkpoint FROM malm.trial_actions g
            WHERE g.org_id=t.org_id AND g.execution_id=t.execution_id AND g.trial_id=t.trial_id
              AND g.attempt=t.attempt AND g.state='verified'
            ORDER BY g.committed_at DESC NULLS LAST,g.created_at DESC LIMIT 1),
          '{"calls":0,"tokens":0}'::jsonb,a.created_at::timestamptz
        FROM malm.attempts t
        JOIN jsonb_to_recordset(${JSON.stringify(savedAllocations)}::jsonb)
          AS a(trial_id text,attempt int,grade_id text,created_at text)
          ON a.trial_id=t.trial_id AND a.attempt=t.attempt
        WHERE t.org_id=${org}::uuid AND t.execution_id=${execution}::uuid`,
    );
  }
  return 'accepted';
};
