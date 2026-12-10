import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';
import { ApiError } from '@malm/contracts';
import {
  executionTrialProgressSchema,
  executionTrialPageSchema,
  type executionWaitSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { trialPageStateSchema } from './trials.schema.ts';

export const selection = (
  org: string,
  evaluation: string,
  execution: string,
  trial?: string,
  join?: SQL,
) => sql`
  FROM malm.executions e
  JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
  JOIN malm.organizations o ON o.id=e.org_id
  LEFT JOIN malm.execution_states es ON es.org_id=e.org_id AND es.execution_id=e.id
  LEFT JOIN LATERAL (
    -- Live, not-yet-materialized selections stay visible as queued no-attempt rows.
    SELECT selected.trial_id,selected.scenario_id,selected.coding_agent_index,
      selected.repetition,selected.attempt
    FROM jsonb_to_recordset(e.selection->'trials') AS selected(
      trial_id text,scenario_id text,coding_agent_index bigint,repetition bigint,attempt int)
    WHERE NOT e.is_materialized
      AND e.status IN ('queued','preparing','running')
      AND ${trial === undefined ? sql`true` : sql`selected.trial_id=${trial}`}
      AND NOT EXISTS(SELECT 1 FROM malm.attempts pending
        WHERE pending.org_id=e.org_id AND pending.execution_id=e.id
          AND pending.trial_id=selected.trial_id)
    UNION ALL
    SELECT t.trial_id,(e.config->'scenarios'->(split_part(t.trial_id,'-',2)::int))->>'id' AS scenario_id,
      split_part(t.trial_id,'-',5)::bigint AS coding_agent_index,
      split_part(t.trial_id,'-',7)::bigint AS repetition,
      t.attempt AS attempt
    FROM (SELECT DISTINCT ON (trial_id) trial_id,attempt FROM malm.attempts
      WHERE org_id=e.org_id AND execution_id=e.id
        AND ${trial === undefined ? sql`true` : sql`trial_id=${trial}`}
      ORDER BY trial_id,attempt DESC) t
  ) s ON true
  LEFT JOIN malm.attempts a ON a.org_id=e.org_id AND a.execution_id=e.id AND a.trial_id=s.trial_id AND a.attempt=s.attempt
  ${join ?? sql``}
  WHERE e.org_id=${org} AND e.evaluation_id=${evaluation} AND e.id=${execution}`;

const trialResult = sql`to_jsonb(s)||jsonb_build_object('status',coalesce(a.status,'queued'),
  'is_retained',(a.controller_id IS NOT NULL AND a.released_at IS NULL),
  'checkpoint',CASE WHEN a.checkpoint IS NULL THEN NULL ELSE jsonb_build_object('sha256',a.checkpoint->>'sha256','bytes',(a.checkpoint->>'bytes')::bigint) END)`;

export const readExecutionTrial = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  trial: string,
) => {
  const result = await client.execute(
    sql`SELECT ${trialResult} AS item ${selection(org, evaluation, execution, trial)} AND s.trial_id=${trial} LIMIT 1`,
  );
  if (!result.rows.length) {
    throw new ApiError(404, 'NOT_FOUND', 'Selected trial not found.');
  }
  return executionTrialPageSchema.shape.items.element.parse(result.rows[0]?.['item']);
};

/**
 * Authoritative outcome for selected slots that never materialized as attempts.
 * A frozen disposition wins; otherwise a cancellation request wins over a failed
 * execution or absent preparation. A null disposition means those slots are
 * still queued.
 */
export const unmaterializedDisposition = sql`
  CASE
    WHEN e.cancel_requested_at IS NOT NULL THEN 'cancelled'
    WHEN es.action->>'failure'='release_replaced' THEN 'failed'
    WHEN (e.status='failed' OR es.action->>'failure'='preparation_failed')
      AND es.preparation IS NULL THEN 'failed'
    ELSE NULL
  END`;

export const classifyUnmaterialized = (
  count: number,
  disposition: 'failed' | 'cancelled' | null,
) => {
  if (count <= 0) {
    return { queued: 0, failed: 0, cancelled: 0 };
  }
  if (disposition === 'failed') {
    return { queued: 0, failed: count, cancelled: 0 };
  }
  if (disposition === 'cancelled') {
    return { queued: 0, failed: 0, cancelled: count };
  }
  return { queued: count, failed: 0, cancelled: 0 };
};

/**
 * Post-stop waits come only from durable attempt state: a stored runtime stop
 * awaiting capture, captured evidence awaiting committed release, or an attempt
 * with no stored stop or capture-stage observation. `finalizing` alone is not a
 * stop proof, so it is only classified here with the stored `stop_proof`.
 */
export const captureWaitExplanation = (counts: {
  missing: number;
  capture: number;
  release: number;
}): z.infer<typeof executionWaitSchema> | undefined => {
  if (counts.missing) {
    return {
      code: 'observation_missing',
      message:
        'Retained trials have no stored stop or capture-stage observation; their stop and release cannot be verified from retained state.',
      trials: counts.missing,
    };
  }
  if (counts.capture) {
    return {
      code: 'awaiting_capture',
      message: 'Runtime stop is recorded. Evidence capture is still pending.',
      trials: counts.capture,
    };
  }
  if (counts.release) {
    return {
      code: 'awaiting_release',
      message: 'Evidence capture is complete; workspace release is not yet committed.',
      trials: counts.release,
    };
  }
  return undefined;
};

/** Counts refer to selected attempts, so retained history never inflates live progress. */
export const readTrialProgress = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  options: { wait?: boolean } = {},
) => {
  const selectedTotal = sql`COALESCE(max((e.selection->'manifest'->>'count')::bigint),count(s.trial_id))`;
  const missingSlots = sql`${selectedTotal}-count(s.trial_id)`;
  const disposition = sql`max(${unmaterializedDisposition})`;
  const result = await client.execute(sql`SELECT jsonb_build_object(
    'total',${selectedTotal},
    'queued',CASE WHEN ${disposition} IS NULL THEN ${selectedTotal}-count(s.trial_id) FILTER (WHERE coalesce(a.status,'queued')<>'queued') ELSE 0 END,
    'preparing',count(*) FILTER (WHERE a.status='preparing'),
    'running',count(*) FILTER (WHERE a.status='running'),
    'finalizing',count(*) FILTER (WHERE a.status='finalizing'),
    'stopping',count(*) FILTER (WHERE a.status='stopping'),
    'completed',count(*) FILTER (WHERE a.status='completed'),
    'failed',count(*) FILTER (WHERE a.status='failed')+CASE WHEN ${disposition}='failed' THEN ${missingSlots} ELSE 0 END,
    'cancelled',count(*) FILTER (WHERE a.status='cancelled')+CASE WHEN ${disposition}='cancelled' THEN ${missingSlots} ELSE 0 END,
    'unknown',count(*) FILTER (WHERE a.status='unknown'),
    'retained',count(*) FILTER (WHERE a.controller_id IS NOT NULL AND a.released_at IS NULL)
  ) || CASE WHEN bool_or(jsonb_typeof(e.selection->'manifest')='object') THEN jsonb_build_object(
    'requested_concurrency',max((e.config->'settings'->>'concurrency')::bigint),
    'effective_concurrency',LEAST(max((e.config->'settings'->>'concurrency')::bigint),max((r.resources->>'concurrency')::bigint)),
    'admitted_pending',count(*) FILTER (WHERE a.controller_id IS NOT NULL AND a.released_at IS NULL AND a.status='preparing'),
    'materialized',max(e.materialized_count)
  ) ELSE '{}'::jsonb END AS counts,
    count(*) FILTER (WHERE a.controller_id IS NOT NULL AND a.released_at IS NULL AND a.status NOT IN ('preparing','running') AND jsonb_typeof(a.capture->'stop_proof') IS DISTINCT FROM 'object' AND COALESCE(a.capture->>'state','')<>'applied') AS wait_missing,
    count(*) FILTER (WHERE a.controller_id IS NOT NULL AND a.released_at IS NULL AND jsonb_typeof(a.capture->'stop_proof')='object' AND COALESCE(a.capture->>'state','')<>'applied') AS wait_capture,
    count(*) FILTER (WHERE a.controller_id IS NOT NULL AND a.released_at IS NULL AND a.capture->>'state'='applied') AS wait_release
  ${selection(org, evaluation, execution)}`);
  const row = result.rows[0];
  const wait = options.wait
    ? captureWaitExplanation({
        missing: Number(row?.['wait_missing'] ?? 0),
        capture: Number(row?.['wait_capture'] ?? 0),
        release: Number(row?.['wait_release'] ?? 0),
      })
    : undefined;
  const counts = executionTrialProgressSchema.parse(row?.['counts']);
  return wait ? executionTrialProgressSchema.parse({ ...counts, wait }) : counts;
};

/** A bounded stable page of the execution's current trial selection. */
export const listExecutionTrials = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  query: { limit: number; cursor: string },
) => {
  const exists = await client.execute(
    sql`SELECT selection->'manifest' AS selection_manifest,materialized_count,is_materialized AS materialization_complete FROM malm.executions WHERE org_id=${org} AND evaluation_id=${evaluation} AND id=${execution}`,
  );
  if (!exists.rows.length) {
    throw new ApiError(404, 'NOT_FOUND', 'Execution not found.');
  }
  const state = trialPageStateSchema.parse(exists.rows[0]);
  const result = await client.execute(sql`SELECT ${trialResult} AS item
    ${selection(org, evaluation, execution)} AND s.trial_id COLLATE "C">${query.cursor} COLLATE "C" ORDER BY s.trial_id COLLATE "C" LIMIT ${query.limit + 1}`);
  const items = result.rows.slice(0, query.limit).map((row) => row['item']);
  const next =
    result.rows.length > query.limit
      ? executionTrialPageSchema.shape.items.element.parse(items.at(-1)).trial_id
      : null;
  return executionTrialPageSchema.parse({
    org_id: org,
    evaluation_id: evaluation,
    execution_id: execution,
    items,
    next_cursor: next,
    ...(state.selection_manifest
      ? {
          selection_sha256: state.selection_manifest.sha256,
          materialization: {
            total: state.selection_manifest.count,
            cursor: state.materialized_count,
            complete: state.materialization_complete,
          },
        }
      : {}),
  });
};
