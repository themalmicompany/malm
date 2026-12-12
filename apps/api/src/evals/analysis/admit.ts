import { and, eq, sql } from 'drizzle-orm';
import type { Transaction } from '../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import { analysisInputLimits, analysisRequestSchema } from '@malm/eval-contracts';
import type { EvalAgent } from '@malm/eval-contracts';
import type { z } from 'zod';
import {
  analysisInventoryDigest,
  analysisInventoryErrorMessage,
  type AnalysisSelection,
} from './selection.ts';
import { selectReadyAnalysis, storedReadySource } from './ready.ts';
import { analyses } from '../database/tables/analyses.ts';
import {
  analysisRowSchema,
  analysisSourceQueryRowSchema,
  type AnalysisFinalizedSource,
  type AnalysisStoredSource,
} from './analysis.schema.ts';
import {
  analystAgent,
  previewAnalysis,
  previewReadyAnalysis,
  publicAnalysis,
  type AnalysisExecutionScope,
} from './admission.ts';

type Scope = AnalysisExecutionScope;
type ReadySource = Exclude<AnalysisStoredSource, AnalysisFinalizedSource>;
type AnalysisRow = z.infer<typeof analysisRowSchema>;

/** A submitted analysis request with its previewed source, verified selection and resolved analyst. */
export type AnalysisAdmission = {
  source: AnalysisStoredSource;
  request: z.infer<typeof analysisRequestSchema>;
  selection?: AnalysisSelection | undefined;
  analyst?: EvalAgent | undefined;
};

const sourceStale = (message: string) => new ApiError(409, 'ANALYSIS_SOURCE_STALE', message);

const lockOrganization = async (client: Transaction, org: string) => {
  const organization = await client.execute(
    sql`SELECT id FROM malm.organizations WHERE id=${org}::uuid AND status='active' FOR NO KEY UPDATE`,
  );
  if (!organization.rows[0]) {
    throw new ApiError(404, 'NOT_FOUND', 'Organization not found.');
  }
};

/** The earlier analysis for this request ID, or null; a different input hash is a conflict. */
const existingAnalysis = async (
  client: Transaction,
  scope: Scope,
  request: { requestId: string; hash: string },
) => {
  const existing = await client
    .select()
    .from(analyses)
    .where(
      and(
        eq(analyses.org_id, scope.org),
        eq(analyses.execution_id, scope.execution),
        eq(analyses.request_id, request.requestId),
      ),
    );
  if (!existing[0]) {
    return null;
  }
  const original = analysisRowSchema.parse(existing[0]);
  if (original.request_sha256 !== request.hash) {
    throw new ApiError(
      409,
      'ANALYSIS_REQUEST_CONFLICT',
      'This analysis request ID was already used with different inputs.',
    );
  }
  return publicAnalysis(client, original);
};

const requirePreviewCurrent = (
  request: z.infer<typeof analysisRequestSchema>,
  preview: { baseline_sha256: string; settings_sha256: string },
) => {
  if (
    request.baseline_sha256 !== preview.baseline_sha256 ||
    request.settings_sha256 !== preview.settings_sha256
  ) {
    throw sourceStale(
      'Evidence or analyst settings changed. Preview again; no analysis was submitted.',
    );
  }
};

/**
 * Recheck cancellation and new evidence inside the allocation transaction; the stored
 * source must equal the selection this caller previewed.
 */
const currentReadySource = async (client: Transaction, scope: Scope, source: ReadySource) => {
  if (source.selection.selected < 1) {
    throw new ApiError(409, 'ANALYSIS_SELECTION_INVALID', analysisInventoryErrorMessage.noCaptured);
  }
  const current = await selectReadyAnalysis(client, scope.org, scope.evaluation, scope.execution);
  if (
    current.scope.request_id !== source.scope.request_id ||
    current.selection.sha256 !== source.selection.sha256
  ) {
    throw sourceStale('Evidence changed. Preview again; no analysis was submitted.');
  }
  return storedReadySource(current.config, current.selection, current.rows, current.scope);
};

const inventoryWithinLimits = ({ inventory }: AnalysisSelection) =>
  inventory.captured_attempts >= 1 &&
  inventory.captured_attempts <= analysisInputLimits.attempts &&
  inventory.bytes <= analysisInputLimits.bytes;

const inventoryMatchesTrials = ({ inventory, trials, unavailable }: AnalysisSelection) =>
  inventory.files === trials.reduce((count, trial) => count + trial.files.length, 0) &&
  inventory.bytes ===
    trials.reduce(
      (total, trial) => total + trial.files.reduce((sum, file) => sum + file.bytes, 0),
      0,
    ) &&
  inventory.sha256 === analysisInventoryDigest(trials, unavailable);

/** The verified inventory describes exactly the selected finalized source, within input limits. */
const selectionMatches = (
  source: AnalysisFinalizedSource,
  selection: AnalysisSelection | undefined,
) => {
  if (!selection) {
    return false;
  }
  const { inventory } = selection;
  return (
    inventory.source_sha256 === source.checkpoint.sha256 &&
    inventory.captured_attempts === selection.trials.length &&
    inventory.unavailable_attempts === selection.unavailable.length &&
    inventory.captured_attempts + inventory.unavailable_attempts ===
      source.manifest.result_entries &&
    inventoryWithinLimits(selection) &&
    inventoryMatchesTrials(selection)
  );
};

const requireFinalizedSourceCurrent = async (
  client: Transaction,
  scope: Scope,
  {
    source,
    selection,
  }: { source: AnalysisFinalizedSource; selection?: AnalysisSelection | undefined },
) => {
  if (!selectionMatches(source, selection)) {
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
      WHERE e.org_id=${scope.org} AND e.evaluation_id=${scope.evaluation} AND e.id=${scope.execution} FOR SHARE OF e`);
  const current = analysisSourceQueryRowSchema.parse(execution.rows[0]);
  if (
    current.result_head?.manifest_sha256 !== source.checkpoint.sha256 ||
    current.work_request.request_id !== source.manifest.request_id
  ) {
    throw sourceStale('The selected checkpoint is no longer current. Preview again.');
  }
};

/** The source to store: a ready source is reselected; a finalized source is checked and kept. */
const storedSource = async (
  client: Transaction,
  scope: Scope,
  { source, selection }: AnalysisAdmission,
): Promise<AnalysisStoredSource> => {
  if ('kind' in source) {
    return currentReadySource(client, scope, source);
  }
  await requireFinalizedSourceCurrent(client, scope, { source, selection });
  return source;
};

const requireNoActiveAnalysis = async (client: Transaction, scope: Scope) => {
  const blocked = await client
    .select({ id: analyses.id })
    .from(analyses)
    .where(
      and(
        eq(analyses.org_id, scope.org),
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
};

/** The newest released success for the same checkpoint and settings, which a new request reuses. */
const reusableAnalysis = async (
  client: Transaction,
  scope: Scope,
  match: { checkpointSha256: string; settingsSha256: string },
) => {
  const reused = await client
    .select()
    .from(analyses)
    .where(
      and(
        eq(analyses.org_id, scope.org),
        eq(analyses.execution_id, scope.execution),
        eq(analyses.status, 'completed'),
        eq(analyses.settings_sha256, match.settingsSha256),
        sql`${analyses.source}->'checkpoint'->>'sha256'=${match.checkpointSha256} AND ${analyses.released_at} IS NOT NULL`,
      ),
    )
    .orderBy(sql`${analyses.created_at} DESC`)
    .limit(1);
  return reused[0] ? analysisRowSchema.parse(reused[0]) : null;
};

/** A reused success completes the new row at once; otherwise the row is queued. */
const reuseFields = (previous: AnalysisRow | null) => {
  if (!previous) {
    return { status: 'queued', output: null, inputSha256: null, reusedId: null, at: null };
  }
  const now = new Date();
  return {
    status: 'completed',
    output: previous.output ? toJsonValue(previous.output) : null,
    inputSha256: previous.input_sha256 ?? null,
    reusedId: previous.reused_analysis_id ?? previous.id,
    at: now,
  };
};

const insertAnalysis = async (
  client: Transaction,
  row: {
    scope: Scope;
    request: z.infer<typeof analysisRequestSchema>;
    hash: string;
    stored: AnalysisStoredSource;
    reviewer: EvalAgent;
    settingsSha256: string;
    previous: AnalysisRow | null;
  },
) => {
  const { scope, request, previous } = row;
  const reuse = reuseFields(previous);
  const inserted = await client.execute(sql`INSERT INTO malm.analyses(
    org_id,execution_id,request_id,request_sha256,source,reviewer_index,reviewer_agent,replaces_existing,settings_sha256,
    status,output,input_sha256,reused_analysis_id,finished_at,released_at)
    VALUES(${scope.org},${scope.execution},${request.request_id},${row.hash},${toJsonValue(row.stored)}::jsonb,
      ${request.reviewer_index},${JSON.stringify(row.reviewer)}::jsonb,${request.replaces_existing},${row.settingsSha256},
      ${reuse.status},${reuse.output}::jsonb,
      ${reuse.inputSha256},${reuse.reusedId},
      ${reuse.at},${reuse.at}) RETURNING *`);
  return publicAnalysis(client, analysisRowSchema.parse(inserted.rows[0]));
};

/** Serialize on the organization before checking bounds and idempotency. Never update execution heads. */
export const admitAnalysis = async (
  client: Transaction,
  org: string,
  admission: AnalysisAdmission,
) => {
  const request = analysisRequestSchema.parse(admission.request);
  const { source } = admission;
  const reviewer = analystAgent(source.config, request.reviewer_index, admission.analyst);
  const preview =
    'kind' in source
      ? previewReadyAnalysis(source, request.reviewer_index, reviewer)
      : previewAnalysis(source, request.reviewer_index, { analyst: reviewer });
  const scope = { org, evaluation: preview.evaluation_id, execution: preview.execution_id };
  const hash = canonicalJson(toJsonValue({ ...scope, ...request })).hash;
  await lockOrganization(client, org);
  const existing = await existingAnalysis(client, scope, { requestId: request.request_id, hash });
  if (existing) {
    return existing;
  }
  requirePreviewCurrent(request, preview);
  const stored = await storedSource(client, scope, admission);
  await requireNoActiveAnalysis(client, scope);
  if (canonicalJson(toJsonValue(stored)).bytes.length > 2 * 1024 ** 2) {
    throw new ApiError(
      409,
      'ANALYSIS_QUEUE_FULL',
      'The analysis source metadata allowance is full. Preserve existing work and try later.',
    );
  }
  const previous =
    'kind' in source || request.replaces_existing
      ? null
      : await reusableAnalysis(client, scope, {
          checkpointSha256: source.checkpoint.sha256,
          settingsSha256: preview.settings_sha256,
        });
  return insertAnalysis(client, {
    scope,
    request,
    hash,
    stored,
    reviewer,
    settingsSha256: preview.settings_sha256,
    previous,
  });
};
