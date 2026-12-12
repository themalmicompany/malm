import type { FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import { ApiError } from '@malm/contracts';
import { analysisRequestSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { readControllerExecutionResultRow } from '../results/controller-execution.ts';
import type { AnalysisFinalizedSource, AnalysisStoredSource } from './analysis.schema.ts';
import { analysisReviewer, readAnalysisByRequest } from './admission.ts';
import { admitAnalysis } from './admit.ts';
import { selectReadyAnalysis, storedReadySource } from './ready.ts';
import {
  analysisInventoryErrorMessage,
  selectAnalysisInventory,
  type AnalysisSelection,
} from './selection.ts';
import { requestTransferSignal } from '../transfer.ts';
import { finalizedReportExists, readySourceError } from './submit.ts';
import {
  analysisExecutionParams,
  finalizedAnalysisSource,
  type AnalysisCall,
  type AnalysisExecutionParams,
  type AnalysisRouteContext,
} from './route-context.ts';

type Submission = AnalysisCall & {
  params: AnalysisExecutionParams;
  body: z.infer<typeof analysisRequestSchema>;
};

type SubmittedSource = {
  selected: AnalysisStoredSource;
  selection?: AnalysisSelection | undefined;
};

const executionScope = (org: string, params: AnalysisExecutionParams) => ({
  org,
  evaluation: params.evaluationId,
  execution: params.executionId,
});

/** The source an earlier submit with this request ID stored, or null for a fresh submit. */
const originalSource = async (context: AnalysisRouteContext, submission: Submission) => {
  try {
    const original = await context.withTenant(submission.request, (client, org) =>
      readAnalysisByRequest(
        client,
        executionScope(org.id, submission.params),
        submission.body.request_id,
      ),
    );
    return original.source;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) {
      throw error;
    }
    return null;
  }
};

const executionExists = (context: AnalysisRouteContext, { request, params }: Submission) =>
  context.withTenant(request, async (client, org) => {
    const found = await client.execute(
      sql`SELECT 1 FROM malm.executions
      WHERE org_id=${org.id} AND evaluation_id=${params.evaluationId} AND id=${params.executionId}`,
    );
    return found.rows.length > 0;
  });

const finalizedSelection = async (
  context: AnalysisRouteContext,
  call: AnalysisCall,
  finalized: AnalysisFinalizedSource,
) => {
  const transfer = requestTransferSignal(call.request, call.reply);
  try {
    return await selectAnalysisInventory(context.store, context.bucket, finalized, transfer.signal);
  } finally {
    transfer.close();
  }
};

const readySelection = async (
  context: AnalysisRouteContext,
  { request, params }: Submission,
  unavailable: ApiError | undefined,
) => {
  try {
    return await context.withTenant(request, (client, org) =>
      selectReadyAnalysis(client, org.id, params.evaluationId, params.executionId),
    );
  } catch (candidate) {
    if (candidate instanceof ApiError && candidate.code === 'ANALYSIS_READY_SOURCE_CANCELLED') {
      throw candidate;
    }
    throw unavailable ?? candidate;
  }
};

const hasFinalizedReport = (context: AnalysisRouteContext, { request, params }: Submission) =>
  finalizedReportExists(() =>
    context.withTenant(request, (client, org) =>
      readControllerExecutionResultRow(
        client,
        org.id,
        params.evaluationId,
        params.executionId,
        undefined,
      ),
    ),
  );

const readySubmitSource = async (
  context: AnalysisRouteContext,
  submission: Submission,
  unavailable: ApiError | undefined,
) => {
  const ready = await readySelection(context, submission, unavailable);
  if (ready.selection.sha256 !== submission.body.baseline_sha256) {
    const stale = await readySourceError(
      ready.selection.sha256,
      submission.body.baseline_sha256,
      async () => hasFinalizedReport(context, submission),
      unavailable,
    );
    if (stale) {
      throw stale;
    }
  }
  if (ready.selection.selected < 1) {
    throw new ApiError(409, 'ANALYSIS_SELECTION_INVALID', analysisInventoryErrorMessage.noCaptured);
  }
  return storedReadySource(ready.config, ready.selection, ready.rows, ready.scope);
};

/** Fresh submit: resolve the finalized report first, then an explicit ready selection. */
const freshSource = async (
  context: AnalysisRouteContext,
  submission: Submission,
): Promise<SubmittedSource> => {
  let unavailable: ApiError | undefined;
  let finalized: AnalysisFinalizedSource | null = null;
  try {
    finalized = await finalizedAnalysisSource(context, submission, submission.body.baseline_sha256);
  } catch (candidate) {
    if (!(candidate instanceof ApiError) || !(await executionExists(context, submission))) {
      throw candidate;
    }
    unavailable = candidate;
  }
  if (finalized) {
    return {
      selected: finalized,
      selection: await finalizedSelection(context, submission, finalized),
    };
  }
  return { selected: await readySubmitSource(context, submission, unavailable) };
};

export const registerAnalysisSubmit = (
  api: FastifyInstance,
  context: AnalysisRouteContext,
  base: string,
) => {
  api.post(base, { config: { access: 'organization' } }, async (request, reply) => {
    const params = await analysisExecutionParams(context, request);
    const body = analysisRequestSchema.parse(request.body);
    const submission = { request, reply, params, body };
    const original = await originalSource(context, submission);
    const { selected, selection } = original
      ? { selected: original, selection: undefined }
      : await freshSource(context, submission);
    const result = await context.withTenant(request, async (client, org) =>
      admitAnalysis(client, org.id, {
        source: selected,
        request: body,
        selection,
        analyst: await analysisReviewer(
          client,
          { org: org.id, execution: params.executionId },
          {
            config: selected.config,
            reviewerIndex: body.reviewer_index,
            reviewModels: context.reviewModels,
          },
        ),
      }),
    );
    return reply.code(202).send(result);
  });
};
