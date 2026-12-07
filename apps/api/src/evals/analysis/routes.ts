import type { FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import { ApiError } from '@malm/contracts';
import {
  analysisPreviewQuerySchema,
  analysisRequestSchema,
  analysisStatusViewSchema,
} from '@malm/eval-contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { evaluationRoutes } from '../definitions/routes.ts';
import {
  readControllerExecutionResultRow,
  readControllerExecutionCheckpoint,
} from '../results/controller-execution.ts';
import {
  analysisSourceCheckpointSchema,
  analysisExecutionParamsSchema,
  analysisResourceParamsSchema,
  analysisArtifactParamsSchema,
  analysisSourceQueryRowSchema,
  type AnalysisFinalizedSource,
  type AnalysisStoredSource,
} from './analysis.schema.ts';
import {
  admitAnalysis,
  analysisReviewer,
  cancelAnalysis,
  analysisOverview,
  previewAnalysis,
  previewReadyAnalysis,
  publicAnalysis,
  readAnalysis,
  readAnalysisByRequest,
  readAnalysisStatus,
} from './admission.ts';
import { readAnalysisCheckpoint } from './artifacts.ts';
import { selectReadyAnalysis, storedReadySource } from './ready.ts';
import {
  analysisInventoryErrorMessage,
  selectAnalysisInventory,
  type AnalysisSelection,
} from './selection.ts';
import { readExecutionEvaluationId } from '../executions/records.ts';
import { requestTransferSignal } from '../transfer.ts';
import { sendArtifactAttachment } from '../attachments.ts';
import type { BrowserReportAccess } from '../../auth/built-in/browser-session.ts';
import { browserAnalysisUrl } from '../results/http/browser-report.ts';
import { finalizedReportExists, readySourceError } from './submit.ts';

export const analysisRoutes = (
  api: FastifyInstance,
  withTenant: Parameters<typeof evaluationRoutes>[1],
  store: ObjectStore,
  bucket: string,
  browserReport?: BrowserReportAccess,
  reviewModels?: readonly string[],
) => {
  const base = '/v1/orgs/:orgId/executions/:executionId/analyses';
  const analysisBase = '/v1/orgs/:orgId/analyses/:analysisId';
  const executionParams = async (request: Parameters<typeof withTenant>[0]) => {
    const parsed = analysisExecutionParamsSchema.parse(request.params);
    const evaluationId = await withTenant(request, (client, org) =>
      readExecutionEvaluationId(client, org.id, parsed.executionId),
    );
    return { ...parsed, evaluationId };
  };
  const analysisParams = (request: Parameters<typeof withTenant>[0]) =>
    analysisResourceParamsSchema.parse(request.params);
  const source = async (
    request: Parameters<typeof withTenant>[0],
    reply: Parameters<typeof requestTransferSignal>[1],
    baseline?: string,
  ) => {
    const params = await executionParams(request);
    const selected = await withTenant(request, async (client, org) => {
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
          store,
          bucket,
          selected.row,
          transfer.signal,
        ),
      });
    } finally {
      transfer.close();
    }
  };
  api.get(base, { config: { access: 'organization' } }, async (request) => {
    const params = await executionParams(request);
    return withTenant(request, (client, org) =>
      analysisOverview(client, org.id, params.evaluationId, params.executionId),
    );
  });
  api.get(`${base}/preview`, { config: { access: 'organization' } }, async (request, reply) => {
    const query = analysisPreviewQuerySchema.parse(request.query);
    if (query.source === 'ready') {
      const params = await executionParams(request);
      const ready = await withTenant(request, (client, org) =>
        selectReadyAnalysis(client, org.id, params.evaluationId, params.executionId),
      );
      const analyst = await withTenant(request, (client, org) =>
        analysisReviewer(
          client,
          org.id,
          params.executionId,
          ready.config,
          query.reviewer_index,
          reviewModels,
        ),
      );
      return previewReadyAnalysis(ready.config, query.reviewer_index, ready, analyst);
    }
    const params = await executionParams(request);
    const selected = await source(request, reply);
    const analyst = await withTenant(request, (client, org) =>
      analysisReviewer(
        client,
        org.id,
        params.executionId,
        selected.config,
        query.reviewer_index,
        reviewModels,
      ),
    );
    const transfer = requestTransferSignal(request, reply);
    try {
      const selection = await selectAnalysisInventory(store, bucket, selected, transfer.signal);
      return previewAnalysis(
        selected,
        query.reviewer_index,
        query.include_inventory ? selection.inventory : undefined,
        analyst,
      );
    } finally {
      transfer.close();
    }
  });
  api.post(base, { config: { access: 'organization' } }, async (request, reply) => {
    const params = await executionParams(request);
    const body = analysisRequestSchema.parse(request.body);
    let selected: AnalysisStoredSource;
    let selection: AnalysisSelection | undefined;
    try {
      const original = await withTenant(request, (client, org) =>
        readAnalysisByRequest(
          client,
          org.id,
          params.evaluationId,
          params.executionId,
          body.request_id,
        ),
      );
      selected = original.source;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) {
        throw error;
      }
      // Fresh submit: resolve the finalized report first, then an explicit ready selection.
      let unavailable: ApiError | undefined;
      let finalized: AnalysisFinalizedSource | null = null;
      try {
        finalized = await source(request, reply, body.baseline_sha256);
      } catch (candidate) {
        if (
          !(candidate instanceof ApiError) ||
          !(await withTenant(request, async (client, org) => {
            const found = await client.execute(
              sql`SELECT 1 FROM malm.executions
              WHERE org_id=${org.id} AND evaluation_id=${params.evaluationId} AND id=${params.executionId}`,
            );
            return found.rows.length > 0;
          }))
        ) {
          throw candidate;
        }
        unavailable = candidate;
      }
      if (finalized) {
        selected = finalized;
        const transfer = requestTransferSignal(request, reply);
        try {
          selection = await selectAnalysisInventory(store, bucket, finalized, transfer.signal);
        } finally {
          transfer.close();
        }
      } else {
        let ready: Awaited<ReturnType<typeof selectReadyAnalysis>>;
        try {
          ready = await withTenant(request, (client, org) =>
            selectReadyAnalysis(client, org.id, params.evaluationId, params.executionId),
          );
        } catch (candidate) {
          if (
            candidate instanceof ApiError &&
            candidate.code === 'ANALYSIS_READY_SOURCE_CANCELLED'
          ) {
            throw candidate;
          }
          throw unavailable ?? candidate;
        }
        if (ready.selection.sha256 !== body.baseline_sha256) {
          const stale = await readySourceError(
            ready.selection.sha256,
            body.baseline_sha256,
            async () =>
              finalizedReportExists(() =>
                withTenant(request, (client, org) =>
                  readControllerExecutionResultRow(
                    client,
                    org.id,
                    params.evaluationId,
                    params.executionId,
                    undefined,
                  ),
                ),
              ),
            unavailable,
          );
          if (stale) {
            throw stale;
          }
        }
        if (ready.selection.selected < 1) {
          throw new ApiError(
            409,
            'ANALYSIS_SELECTION_INVALID',
            analysisInventoryErrorMessage.noCaptured,
          );
        }
        selected = storedReadySource(ready.config, ready.selection, ready.rows, ready.scope);
      }
    }
    const result = await withTenant(request, async (client, org) =>
      admitAnalysis(
        client,
        org.id,
        selected,
        body,
        selection,
        await analysisReviewer(
          client,
          org.id,
          params.executionId,
          selected.config,
          body.reviewer_index,
          reviewModels,
        ),
      ),
    );
    return reply.code(202).send(result);
  });
  api.get(analysisBase, { config: { access: 'organization' } }, async (request) => {
    const params = analysisParams(request);
    return withTenant(request, async (client, org) => {
      const status = await publicAnalysis(
        client,
        await readAnalysisStatus(client, org.id, params.analysisId),
      );
      if (request.headers['malm-analysis-view'] !== '1') {
        return status;
      }
      // The view link is opt-in: released strict parsers never receive the extra field.
      return analysisStatusViewSchema.parse({
        ...status,
        view_url:
          browserReport &&
          status.output &&
          status.released_at !== null &&
          (await browserReport.canLinkToOrganization(org.id))
            ? browserAnalysisUrl(browserReport.reportsOrigin, {
                orgId: org.id,
                evaluationId: status.evaluation_id,
                executionId: status.execution_id,
                analysisId: params.analysisId,
              })
            : null,
      });
    });
  });
  api.post(`${analysisBase}/cancel`, { config: { access: 'organization' } }, async (request) => {
    const params = analysisParams(request);
    return withTenant(request, async (client, org) =>
      cancelAnalysis(client, await readAnalysisStatus(client, org.id, params.analysisId)),
    );
  });
  for (const artifact of [false, true]) {
    api.get(
      `${analysisBase}/${artifact ? 'artifacts/:index' : 'checkpoint'}`,
      { config: { access: 'organization' } },
      async (request, reply) => {
        const params = (
          artifact ? analysisArtifactParamsSchema : analysisResourceParamsSchema
        ).parse(request.params);
        const row = await withTenant(request, (client, org) =>
          readAnalysis(client, org.id, params.analysisId),
        );
        const transfer = requestTransferSignal(request, reply);
        try {
          const { manifest, prefix } = await readAnalysisCheckpoint(
            store,
            bucket,
            row,
            transfer.signal,
          );
          if (!artifact) {
            return await reply.header('Cache-Control', 'private, no-store').send(manifest);
          }
          const index = analysisArtifactParamsSchema.parse(request.params).index;
          const file = manifest.files[index];
          if (!file) {
            throw new ApiError(404, 'NOT_FOUND', 'Analysis artifact not found.');
          }
          const body = await store.readVerified(
            { bucket, key: `${prefix}/objects/${file.sha256}`, ...file },
            transfer.signal,
          );
          return await sendArtifactAttachment(
            reply,
            { index, bytes: file.bytes, sha256: file.sha256 },
            body,
          );
        } finally {
          transfer.close();
        }
      },
    );
  }
};
