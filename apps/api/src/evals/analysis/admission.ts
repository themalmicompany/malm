import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { Transaction } from '../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import {
  analystSettings,
  analysisAllowance,
  analysisInputLimits,
  analysisPreviewSchema,
  analysisRequestSchema,
  analysisSourceIdentity,
  analysisStatusSchema,
  analysisOverviewSchema,
  resolveReviewAgent,
} from '@malm/eval-contracts';
import type {
  analysisInventorySchema,
  EvalAgent,
  hostedEvalConfigSchema,
} from '@malm/eval-contracts';
import { noReviewModelMessage } from '../executions/admission.ts';
import type { z } from 'zod';
import {
  analysisInventoryDigest,
  analysisInventoryErrorMessage,
  type AnalysisSelection,
} from './selection.ts';
import type { ReadyAnalysisSelection } from './ready.ts';
import { selectReadyAnalysis, storedReadySource } from './ready.ts';
import { analysisSourceCurrent } from './source.ts';
import { analyses } from '../database/tables/analyses.ts';
import {
  analysisRowSchema,
  analysisStatusRowSchema,
  analysisSourceQueryRowSchema,
  type AnalysisFinalizedSource,
  type AnalysisStoredSource,
} from './analysis.schema.ts';

type Source = AnalysisStoredSource;

const analysisNotChecked = [
  'Live model/provider access',
  'Reviewer image/capacity',
  'Actual retained file readability',
] as const;

/** The routes pass the agent resolved by `analysisReviewer`; without one, the chosen agent itself. */
const analystAgent = (
  config: Pick<z.infer<typeof hostedEvalConfigSchema>, 'agents'>,
  reviewerIndex: number,
  analyst?: EvalAgent,
) => {
  const agent = analyst ?? config.agents[reviewerIndex];
  if (!agent) {
    throw new ApiError(
      400,
      'ANALYSIS_REVIEWER_INVALID',
      'Choose an agent from the saved execution.',
    );
  }
  return agent;
};

const previewReviewer = (reviewer: EvalAgent) => {
  const settings = analystSettings(reviewer, reviewer.kind === 'codex' ? 'high' : null);
  return {
    settings_sha256: settings.sha256,
    reviewer: { coding_agent: reviewer.kind, model: reviewer.model },
  };
};

export const previewAnalysis = (
  source: AnalysisFinalizedSource,
  reviewerIndex: number,
  inventory?: z.infer<typeof analysisInventorySchema>,
  analyst?: EvalAgent,
) => {
  const reviewer = previewReviewer(analystAgent(source.config, reviewerIndex, analyst));
  return analysisPreviewSchema.parse({
    evaluation_id: source.manifest.evaluation_id,
    execution_id: source.manifest.execution_id,
    source_request_id: source.manifest.request_id,
    baseline_sha256: source.checkpoint.sha256,
    settings_sha256: reviewer.settings_sha256,
    reviewer_index: reviewerIndex,
    reviewer: reviewer.reviewer,
    trial_count: source.manifest.result_entries,
    model_allowance: analysisAllowance,
    not_checked: [...analysisNotChecked],
    ...(inventory ? { inventory } : {}),
  });
};

/**
 * Preview an opt-in ready source from verified, released attempts without a finalized report.
 * `baseline_sha256` is the ready-selection digest so the preview names its exact evidence.
 */
export const previewReadyAnalysis = (
  config: ReadyAnalysisSelection['config'],
  reviewerIndex: number,
  ready: Pick<ReadyAnalysisSelection, 'scope' | 'selection'>,
  analyst?: EvalAgent,
) => {
  const reviewer = previewReviewer(analystAgent(config, reviewerIndex, analyst));
  return analysisPreviewSchema.parse({
    evaluation_id: ready.scope.evaluation_id,
    execution_id: ready.scope.execution_id,
    source_request_id: ready.scope.request_id,
    baseline_sha256: ready.selection.sha256,
    settings_sha256: reviewer.settings_sha256,
    reviewer_index: reviewerIndex,
    reviewer: reviewer.reviewer,
    trial_count: ready.selection.total,
    model_allowance: analysisAllowance,
    not_checked: [...analysisNotChecked],
    ready_selection: ready.selection,
  });
};

const analysisSelect = sql`SELECT a.* FROM malm.analyses a
  JOIN malm.executions e ON e.org_id=a.org_id AND e.id=a.execution_id`;

const foundAnalysis = async (client: Transaction, query: SQL) => {
  const found = await client.execute(query);
  if (!found.rows[0]) {
    throw new ApiError(404, 'NOT_FOUND', 'Analysis not found.');
  }
  return analysisRowSchema.parse(found.rows[0]);
};

export const readAnalysis = (client: Transaction, org: string, id: string) =>
  foundAnalysis(client, sql`${analysisSelect} WHERE a.org_id=${org} AND a.id=${id}`);

/** The client's request id is the idempotency key per (org_id, execution_id). */
export const readAnalysisByRequest = (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  requestId: string,
) =>
  foundAnalysis(
    client,
    sql`${analysisSelect}
    WHERE a.org_id=${org} AND e.evaluation_id=${evaluation} AND a.execution_id=${execution} AND a.request_id=${requestId}`,
  );

/** Status and cancel read only their own columns, so an older release's row stays operable. */
export const readAnalysisStatus = async (client: Transaction, org: string, id: string) => {
  const [row] = (await client.execute(sql`${analysisSelect} WHERE a.org_id=${org} AND a.id=${id}`))
    .rows;
  if (!row) {
    throw new ApiError(404, 'NOT_FOUND', 'Analysis not found.');
  }
  return analysisStatusRowSchema.parse(row);
};

export const publicAnalysis = async (
  client: Transaction,
  row: z.infer<typeof analysisStatusRowSchema>,
) => {
  const result =
    await client.execute(sql`SELECT e.config AS config_snapshot,st.result_head,r.request AS work_request
    FROM malm.executions e
    JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
    LEFT JOIN malm.execution_states st ON st.org_id=e.org_id AND st.execution_id=e.id
    WHERE e.org_id=${row.org_id} AND e.evaluation_id=${row.evaluation_id} AND e.id=${row.execution_id}`);
  const current = analysisSourceQueryRowSchema.parse(result.rows[0]);
  const identity = analysisSourceIdentity(row.source);
  const reviewer = previewReviewer(row.reviewer_agent);
  return analysisStatusSchema.parse({
    id: row.id,
    evaluation_id: row.evaluation_id,
    execution_id: row.execution_id,
    source_request_id: identity.request_id,
    source_sha256: identity.sha256,
    is_source_current: analysisSourceCurrent(row.source, current),
    is_settings_current: row.settings_sha256 === reviewer.settings_sha256,
    settings_sha256: row.settings_sha256 ?? reviewer.settings_sha256,
    reviewer: reviewer.reviewer,
    status: row.status,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    finished_at: row.finished_at?.toISOString() ?? null,
    cancel_requested_at: row.cancel_requested_at?.toISOString() ?? null,
    released_at: row.released_at?.toISOString() ?? null,
    message: row.message,
    reused_analysis_id: row.reused_analysis_id,
    output: row.output,
  });
};

/** Statuses of later analyses by the same reviewer for the same execution, newest first. */
export const newerAnalysisStatuses = async (
  client: Transaction,
  row: z.infer<typeof analysisRowSchema>,
) =>
  (
    await client.execute(sql`
      SELECT status FROM malm.analyses a
      WHERE a.org_id=${row.org_id} AND a.execution_id=${row.execution_id}
        AND a.reviewer_index=${row.reviewer_index}
        AND (a.created_at, a.id) > (SELECT created_at, id FROM malm.analyses WHERE org_id=${row.org_id} AND id=${row.id})
      ORDER BY a.created_at DESC, a.id DESC`)
  ).rows.map((entry) => analysisStatusSchema.shape.status.parse(entry['status']));

/**
 * The agent that runs an analysis: the chosen agent itself when it is served and not on the plan,
 * else the first served review model. Refused only when the gateway serves no review model.
 */
export const analysisReviewerFor = (
  config: Pick<z.infer<typeof hostedEvalConfigSchema>, 'agents'>,
  reviewerIndex: number,
  usesPlanAuth: boolean,
  reviewModels: readonly string[] | undefined,
) => {
  const agent = analystAgent(config, reviewerIndex);
  const reviewer = resolveReviewAgent(agent, reviewModels, usesPlanAuth && agent.kind === 'claude');
  if (!reviewer) {
    throw new ApiError(400, 'TRIAL_PLAN_REVIEW_UNSUPPORTED', noReviewModelMessage('analysis'));
  }
  return reviewer;
};

export const analysisReviewer = async (
  client: Transaction,
  org: string,
  execution: string,
  config: Pick<z.infer<typeof hostedEvalConfigSchema>, 'agents'>,
  reviewerIndex: number,
  reviewModels: readonly string[] | undefined,
) => {
  const [row] = (
    await client.execute(
      sql`SELECT uses_plan_auth FROM malm.executions WHERE org_id=${org}::uuid AND id=${execution}::uuid`,
    )
  ).rows;
  return analysisReviewerFor(config, reviewerIndex, row?.['uses_plan_auth'] === true, reviewModels);
};

/** Serialize on the organization before checking bounds and idempotency. Never update execution heads. */
export const admitAnalysis = async (
  client: Transaction,
  org: string,
  source: Source,
  raw: z.infer<typeof analysisRequestSchema>,
  selection?: AnalysisSelection,
  analyst?: EvalAgent,
) => {
  const request = analysisRequestSchema.parse(raw);
  const reviewer = analystAgent(source.config, request.reviewer_index, analyst);
  const preview =
    'kind' in source
      ? previewReadyAnalysis(source.config, request.reviewer_index, source, reviewer)
      : previewAnalysis(source, request.reviewer_index, undefined, reviewer);
  const scope = { org, evaluation: preview.evaluation_id, execution: preview.execution_id };
  const hash = canonicalJson(toJsonValue({ ...scope, ...request })).hash;
  const organization = await client.execute(
    sql`SELECT id FROM malm.organizations WHERE id=${org}::uuid AND status='active' FOR NO KEY UPDATE`,
  );
  if (!organization.rows[0]) {
    throw new ApiError(404, 'NOT_FOUND', 'Organization not found.');
  }
  const existing = await client
    .select()
    .from(analyses)
    .where(
      and(
        eq(analyses.org_id, org),
        eq(analyses.execution_id, scope.execution),
        eq(analyses.request_id, request.request_id),
      ),
    );
  if (existing[0]) {
    const original = analysisRowSchema.parse(existing[0]);
    if (original.request_sha256 !== hash) {
      throw new ApiError(
        409,
        'ANALYSIS_REQUEST_CONFLICT',
        'This analysis request ID was already used with different inputs.',
      );
    }
    return publicAnalysis(client, original);
  }
  if (
    request.baseline_sha256 !== preview.baseline_sha256 ||
    request.settings_sha256 !== preview.settings_sha256
  ) {
    throw new ApiError(
      409,
      'ANALYSIS_SOURCE_STALE',
      'Evidence or analyst settings changed. Preview again; no analysis was submitted.',
    );
  }
  let stored: Source = source;
  if ('kind' in source) {
    if (source.selection.selected < 1) {
      throw new ApiError(
        409,
        'ANALYSIS_SELECTION_INVALID',
        analysisInventoryErrorMessage.noCaptured,
      );
    }
    // Recheck cancellation and new evidence inside the allocation transaction; the stored
    // source must equal the selection this caller previewed.
    const current = await selectReadyAnalysis(client, org, scope.evaluation, scope.execution);
    if (
      current.scope.request_id !== source.scope.request_id ||
      current.selection.sha256 !== source.selection.sha256
    ) {
      throw new ApiError(
        409,
        'ANALYSIS_SOURCE_STALE',
        'Evidence changed. Preview again; no analysis was submitted.',
      );
    }
    stored = storedReadySource(current.config, current.selection, current.rows, current.scope);
  } else {
    if (
      !selection ||
      selection.inventory.source_sha256 !== source.checkpoint.sha256 ||
      selection.inventory.captured_attempts !== selection.trials.length ||
      selection.inventory.unavailable_attempts !== selection.unavailable.length ||
      selection.inventory.captured_attempts + selection.inventory.unavailable_attempts !==
        source.manifest.result_entries ||
      selection.inventory.captured_attempts < 1 ||
      selection.inventory.captured_attempts > analysisInputLimits.attempts ||
      selection.inventory.bytes > analysisInputLimits.bytes ||
      selection.inventory.files !==
        selection.trials.reduce((count, trial) => count + trial.files.length, 0) ||
      selection.inventory.bytes !==
        selection.trials.reduce(
          (total, trial) => total + trial.files.reduce((sum, file) => sum + file.bytes, 0),
          0,
        ) ||
      selection.inventory.sha256 !==
        analysisInventoryDigest(selection.trials, selection.unavailable)
    ) {
      throw new ApiError(
        409,
        'ANALYSIS_SELECTION_INVALID',
        'The verified analysis inventory does not match the selected source. Preview again.',
      );
    }
    const execution =
      await client.execute(sql`SELECT e.config AS config_snapshot,st.result_head,r.request AS work_request
      FROM malm.executions e
      JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
      LEFT JOIN malm.execution_states st ON st.org_id=e.org_id AND st.execution_id=e.id
      WHERE e.org_id=${org} AND e.evaluation_id=${scope.evaluation} AND e.id=${scope.execution} FOR SHARE OF e`);
    const current = analysisSourceQueryRowSchema.parse(execution.rows[0]);
    if (
      current.result_head?.manifest_sha256 !== source.checkpoint.sha256 ||
      current.work_request.request_id !== source.manifest.request_id
    ) {
      throw new ApiError(
        409,
        'ANALYSIS_SOURCE_STALE',
        'The selected checkpoint is no longer current. Preview again.',
      );
    }
  }
  const blocked = await client
    .select({ id: analyses.id })
    .from(analyses)
    .where(
      and(
        eq(analyses.org_id, org),
        eq(analyses.execution_id, scope.execution),
        sql`(${analyses.status} IN ('queued','preparing','running','recovery_required') OR (${analyses.reviewer} IS NOT NULL AND ${analyses.released_at} IS NULL))`,
      ),
    )
    .limit(1);
  if (blocked.length) {
    throw new ApiError(
      409,
      'ANALYSIS_ACTIVE',
      'An analysis is active or requires recovery. Inspect it before submitting another request.',
    );
  }
  if (canonicalJson(toJsonValue(stored)).bytes.length > 2 * 1024 ** 2) {
    throw new ApiError(
      409,
      'ANALYSIS_QUEUE_FULL',
      'The analysis source metadata allowance is full. Preserve existing work and try later.',
    );
  }
  const reused =
    !('kind' in source) && !request.replaces_existing
      ? await client
          .select()
          .from(analyses)
          .where(
            and(
              eq(analyses.org_id, org),
              eq(analyses.execution_id, scope.execution),
              eq(analyses.status, 'completed'),
              eq(analyses.settings_sha256, preview.settings_sha256),
              sql`${analyses.source}->'checkpoint'->>'sha256'=${source.checkpoint.sha256} AND ${analyses.released_at} IS NOT NULL`,
            ),
          )
          .orderBy(sql`${analyses.created_at} DESC`)
          .limit(1)
      : [];
  const previous = reused[0] ? analysisRowSchema.parse(reused[0]) : null;
  const now = new Date();
  const inserted = await client.execute(sql`INSERT INTO malm.analyses(
    org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,replaces_existing,model_budget,settings_sha256,
    status,output,input_sha256,reused_analysis_id,finished_at,released_at)
    VALUES(${org},${scope.execution},${request.request_id},${hash},${toJsonValue(stored)}::jsonb,
      ${request.reviewer_index},${JSON.stringify(reviewer)}::jsonb,${request.replaces_existing},${toJsonValue(analysisAllowance)}::jsonb,${preview.settings_sha256},
      ${previous ? 'completed' : 'queued'},${previous?.output ? toJsonValue(previous.output) : null}::jsonb,
      ${previous?.input_sha256 ?? null},${previous ? (previous.reused_analysis_id ?? previous.id) : null},
      ${previous ? now : null},${previous ? now : null}) RETURNING *`);
  return publicAnalysis(client, analysisRowSchema.parse(inserted.rows[0]));
};

export const cancelAnalysis = async (
  client: Transaction,
  row: z.infer<typeof analysisStatusRowSchema>,
) => {
  if (['queued', 'preparing', 'running', 'recovery_required'].includes(row.status)) {
    await client
      .update(analyses)
      .set({ cancel_requested_at: new Date(), updated_at: new Date() })
      .where(
        and(
          eq(analyses.org_id, row.org_id),
          eq(analyses.id, row.id),
          sql`${analyses.status} IN ('queued','preparing','running','recovery_required')`,
        ),
      );
  }
  return publicAnalysis(client, await readAnalysisStatus(client, row.org_id, row.id));
};

/** Failed attempts do not hide an earlier success for the current evidence and settings. */
export const analysisOverview = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
) => {
  const latest = await client.execute(sql`${analysisSelect}
    WHERE a.org_id=${org} AND e.evaluation_id=${evaluation} AND a.execution_id=${execution}
    ORDER BY a.created_at DESC, a.id DESC LIMIT 1`);
  if (!latest.rows[0]) {
    return analysisOverviewSchema.parse({ latest: null, matching_success: null });
  }
  const newest = analysisRowSchema.parse(latest.rows[0]);
  const candidates =
    await client.execute(sql`SELECT DISTINCT ON (a.reviewer_index) a.* FROM malm.analyses a
    JOIN malm.executions e ON e.org_id=a.org_id AND e.id=a.execution_id
    JOIN malm.execution_states st ON st.org_id=e.org_id AND st.execution_id=e.id
    WHERE a.org_id=${org} AND e.evaluation_id=${evaluation} AND a.execution_id=${execution}
      AND a.status='completed' AND a.released_at IS NOT NULL
      AND a.source->'checkpoint'->>'sha256'=st.result_head->>'manifest_sha256'
      AND a.source->'manifest'->>'request_id'=e.current_request_id::text
    ORDER BY a.reviewer_index,a.created_at DESC,a.id DESC`);
  const successes = await Promise.all(
    candidates.rows.map((row) => publicAnalysis(client, analysisRowSchema.parse(row))),
  );
  return analysisOverviewSchema.parse({
    latest: await publicAnalysis(client, newest),
    matching_success:
      successes
        .filter((row) => row.is_source_current && row.is_settings_current)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null,
  });
};
