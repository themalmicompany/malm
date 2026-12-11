import type { FastifyReply } from 'fastify';
import { sql } from 'drizzle-orm';
import { ApiError } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { evaluationRoutes } from '../definitions/routes.ts';
import {
  readControllerExecutionResultRow,
  readControllerExecutionCheckpoint,
} from '../results/controller-execution.ts';
import {
  analysisSourceCheckpointSchema,
  analysisExecutionParamsSchema,
  analysisSourceQueryRowSchema,
} from './analysis.schema.ts';
import { readExecutionEvaluationId } from '../executions/records.ts';
import { requestTransferSignal } from '../transfer.ts';
import type { BrowserReportAccess } from '../../auth/built-in/browser-session.ts';

/** What the analysis routes share: tenant access, evidence storage and the served review models. */
export type AnalysisRouteContext = {
  withTenant: Parameters<typeof evaluationRoutes>[1];
  store: ObjectStore;
  bucket: string;
  browserReport?: BrowserReportAccess | undefined;
  reviewModels?: readonly string[] | undefined;
};

export type AnalysisRequest = Parameters<AnalysisRouteContext['withTenant']>[0];

/** One HTTP exchange; the reply aborts object transfers when the client goes away. */
export type AnalysisCall = { request: AnalysisRequest; reply: FastifyReply };

export const analysisExecutionParams = async (
  context: AnalysisRouteContext,
  request: AnalysisRequest,
) => {
  const parsed = analysisExecutionParamsSchema.parse(request.params);
  const evaluationId = await context.withTenant(request, (client, org) =>
    readExecutionEvaluationId(client, org.id, parsed.executionId),
  );
  return { ...parsed, evaluationId };
};

export type AnalysisExecutionParams = Awaited<ReturnType<typeof analysisExecutionParams>>;

/** The finalized acknowledged report of the execution, pinned to `baseline` when one is given. */
export const finalizedAnalysisSource = async (
  context: AnalysisRouteContext,
  { request, reply }: AnalysisCall,
  baseline?: string,
) => {
  const params = await analysisExecutionParams(context, request);
  const selected = await context.withTenant(request, async (client, org) => {
    const row = await readControllerExecutionResultRow(
      client,
      org.id,
      params.evaluationId,
      params.executionId,
      baseline,
    );
    if (!row) {
      throw new ApiError(
        409,
        'ANALYSIS_SOURCE_UNAVAILABLE',
        'Analysis needs a finalized acknowledged controller report.',
      );
    }
    const execution =
      await client.execute(sql`SELECT e.config AS config_snapshot,st.result_head,r.request AS work_request
      FROM malm.executions e
      JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
      LEFT JOIN malm.execution_states st ON st.org_id=e.org_id AND st.execution_id=e.id
      WHERE e.org_id=${org.id} AND e.evaluation_id=${params.evaluationId} AND e.id=${params.executionId}`);
    return { row, config: analysisSourceQueryRowSchema.parse(execution.rows[0]).config_snapshot };
  });
  const transfer = requestTransferSignal(request, reply);
  try {
    return analysisSourceCheckpointSchema.parse({
      config: selected.config,
      checkpoint: selected.row.ref,
      manifest: await readControllerExecutionCheckpoint(
        context.store,
        context.bucket,
        selected.row,
        transfer.signal,
      ),
    });
  } finally {
    transfer.close();
  }
};
