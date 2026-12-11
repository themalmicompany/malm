import type { FastifyInstance } from 'fastify';
import { ApiError } from '@malm/contracts';
import { analysisPreviewQuerySchema, analysisStatusViewSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { analysisResourceParamsSchema, analysisArtifactParamsSchema } from './analysis.schema.ts';
import {
  analysisReviewer,
  cancelAnalysis,
  analysisOverview,
  previewAnalysis,
  previewReadyAnalysis,
  publicAnalysis,
  readAnalysis,
  readAnalysisStatus,
} from './admission.ts';
import { readAnalysisCheckpoint } from './artifacts.ts';
import { selectReadyAnalysis } from './ready.ts';
import { selectAnalysisInventory } from './selection.ts';
import { requestTransferSignal } from '../transfer.ts';
import { sendArtifactAttachment } from '../attachments.ts';
import { browserAnalysisUrl } from '../results/http/browser-report.ts';
import { registerAnalysisSubmit } from './submit-route.ts';
import {
  analysisExecutionParams,
  finalizedAnalysisSource,
  type AnalysisCall,
  type AnalysisRequest,
  type AnalysisRouteContext,
} from './route-context.ts';

const base = '/v1/orgs/:orgId/executions/:executionId/analyses';
const analysisBase = '/v1/orgs/:orgId/analyses/:analysisId';

type PreviewQuery = z.infer<typeof analysisPreviewQuerySchema>;

const previewReady = async (
  context: AnalysisRouteContext,
  request: AnalysisRequest,
  query: PreviewQuery,
) => {
  const params = await analysisExecutionParams(context, request);
  const ready = await context.withTenant(request, (client, org) =>
    selectReadyAnalysis(client, org.id, params.evaluationId, params.executionId),
  );
  const analyst = await context.withTenant(request, (client, org) =>
    analysisReviewer(
      client,
      { org: org.id, execution: params.executionId },
      {
        config: ready.config,
        reviewerIndex: query.reviewer_index,
        reviewModels: context.reviewModels,
      },
    ),
  );
  return previewReadyAnalysis(ready, query.reviewer_index, analyst);
};

const previewFinalized = async (
  context: AnalysisRouteContext,
  call: AnalysisCall,
  query: PreviewQuery,
) => {
  const params = await analysisExecutionParams(context, call.request);
  const selected = await finalizedAnalysisSource(context, call);
  const analyst = await context.withTenant(call.request, (client, org) =>
    analysisReviewer(
      client,
      { org: org.id, execution: params.executionId },
      {
        config: selected.config,
        reviewerIndex: query.reviewer_index,
        reviewModels: context.reviewModels,
      },
    ),
  );
  const transfer = requestTransferSignal(call.request, call.reply);
  try {
    const selection = await selectAnalysisInventory(
      context.store,
      context.bucket,
      selected,
      transfer.signal,
    );
    return previewAnalysis(selected, query.reviewer_index, {
      inventory: query.include_inventory ? selection.inventory : undefined,
      analyst,
    });
  } finally {
    transfer.close();
  }
};

const registerPreviewRoutes = (api: FastifyInstance, context: AnalysisRouteContext) => {
  api.get(base, { config: { access: 'organization' } }, async (request) => {
    const params = await analysisExecutionParams(context, request);
    return context.withTenant(request, (client, org) =>
      analysisOverview(client, {
        org: org.id,
        evaluation: params.evaluationId,
        execution: params.executionId,
      }),
    );
  });
  api.get(`${base}/preview`, { config: { access: 'organization' } }, async (request, reply) => {
    const query = analysisPreviewQuerySchema.parse(request.query);
    return query.source === 'ready'
      ? previewReady(context, request, query)
      : previewFinalized(context, { request, reply }, query);
  });
};

/** The view link is opt-in: released strict parsers never receive the extra field. */
const analysisStatus = (context: AnalysisRouteContext, request: AnalysisRequest) => {
  const params = analysisResourceParamsSchema.parse(request.params);
  return context.withTenant(request, async (client, org) => {
    const status = await publicAnalysis(
      client,
      await readAnalysisStatus(client, org.id, params.analysisId),
    );
    if (request.headers['malm-analysis-view'] !== '1') {
      return status;
    }
    const { browserReport } = context;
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
};

const registerStatusRoutes = (api: FastifyInstance, context: AnalysisRouteContext) => {
  api.get(analysisBase, { config: { access: 'organization' } }, async (request) =>
    analysisStatus(context, request),
  );
  api.post(`${analysisBase}/cancel`, { config: { access: 'organization' } }, async (request) => {
    const params = analysisResourceParamsSchema.parse(request.params);
    return context.withTenant(request, async (client, org) =>
      cancelAnalysis(client, await readAnalysisStatus(client, org.id, params.analysisId)),
    );
  });
};

const sendAnalysisFile = async (
  context: AnalysisRouteContext,
  { request, reply }: AnalysisCall,
  artifact: boolean,
) => {
  const params = (artifact ? analysisArtifactParamsSchema : analysisResourceParamsSchema).parse(
    request.params,
  );
  const row = await context.withTenant(request, (client, org) =>
    readAnalysis(client, org.id, params.analysisId),
  );
  const transfer = requestTransferSignal(request, reply);
  try {
    const { manifest, prefix } = await readAnalysisCheckpoint(
      context.store,
      context.bucket,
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
    const body = await context.store.readVerified(
      { bucket: context.bucket, key: `${prefix}/objects/${file.sha256}`, ...file },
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
};

export const analysisRoutes = (api: FastifyInstance, context: AnalysisRouteContext) => {
  registerPreviewRoutes(api, context);
  registerAnalysisSubmit(api, context, base);
  registerStatusRoutes(api, context);
  for (const artifact of [false, true]) {
    api.get(
      `${analysisBase}/${artifact ? 'artifacts/:index' : 'checkpoint'}`,
      { config: { access: 'organization' } },
      async (request, reply) => sendAnalysisFile(context, { request, reply }, artifact),
    );
  }
};
