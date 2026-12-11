import type { FastifyInstance, FastifyReply } from 'fastify';
import { Readable } from 'node:stream';
import { controllerResultPageQuerySchema } from '@malm/eval-contracts';
import type { evaluationRoutes } from '../../definitions/routes.ts';
import type { createObjectStore } from '@malm/object-storage';
import {
  artifactParamsSchema,
  savedResultQuerySchema,
  attemptDownloadParamsSchema,
  attemptArtifactParamsSchema,
  reportFileParamsSchema,
  controllerSavedParamsSchema,
  controllerSavedArtifactParamsSchema,
} from '../results.schema.ts';
import { requestTransferSignal } from '../../transfer.ts';
import { sendArtifactAttachment } from '../../attachments.ts';
import { readInteractiveReportFile, sendInteractiveReportFile } from './interactive-report.ts';
import { ApiError } from '@malm/contracts';
import { readControllerResultRow, readControllerResultCheckpoint } from '../controller.ts';
import {
  readControllerExecutionResultRow,
  readControllerExecutionCheckpoint,
  readControllerResultPage,
} from '../controller-execution.ts';
import {
  readControllerSavedResultRow,
  readControllerSavedCheckpoint,
} from '../controller-saved.ts';
import { executionOnlyParamsSchema, readExecutionEvaluationId } from '../../executions/records.ts';
import { orgParamsSchema } from '../../../request-handling/request.schema.ts';

type ResultRoutes = {
  api: FastifyInstance;
  withTenant: Parameters<typeof evaluationRoutes>[1];
  store: ReturnType<typeof createObjectStore>;
  bucket: string;
};
type ResultRequest = Parameters<ResultRoutes['withTenant']>[0];

const base = '/v1/orgs/:orgId/executions/:executionId';

const executionParams = async (routes: ResultRoutes, request: ResultRequest) => {
  const orgId = orgParamsSchema.parse(request.params).orgId;
  const executionId = executionOnlyParamsSchema.parse(request.params).executionId;
  const evaluationId = await routes.withTenant(request, (client, org) =>
    readExecutionEvaluationId(client, org.id, executionId),
  );
  return { orgId, evaluationId, executionId };
};

/** The finalized parent result row, pinned to `baseline` when one is given. */
const readParentRow = (
  routes: ResultRoutes,
  request: ResultRequest,
  pinned: { evaluationId: string; executionId: string; baseline: string | undefined },
) =>
  routes.withTenant(request, (client, org) =>
    readControllerExecutionResultRow(
      client,
      org.id,
      pinned.evaluationId,
      pinned.executionId,
      pinned.baseline,
    ),
  );

// Headers go on before any await so an error reply is not cacheable either.
const privateJson = (reply: FastifyReply) =>
  reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');

const savedGradeRoutes = (routes: ResultRoutes) => {
  const { api, withTenant, store, bucket } = routes;
  const savedRoot = `${base}/trials/:trialId/attempts/:attempt/grades/:gradeId`;
  for (const artifact of [false, true]) {
    api.get(
      `${savedRoot}/${artifact ? 'artifacts/:index' : 'checkpoint'}`,
      { config: { access: 'organization' } },
      async (request, reply) => {
        const parsed = (
          artifact ? controllerSavedArtifactParamsSchema : controllerSavedParamsSchema
        ).parse(request.params);
        const scope = await executionParams(routes, request);
        const params = {
          ...parsed,
          evaluationId: scope.evaluationId,
          executionId: scope.executionId,
        };
        const row = await withTenant(request, (client, org) =>
          readControllerSavedResultRow(
            client,
            org.id,
            params.evaluationId,
            params.executionId,
            params.trialId,
            params.attempt,
            params.gradeId,
          ),
        );
        const transfer = requestTransferSignal(request, reply);
        try {
          const manifest = await readControllerSavedCheckpoint(store, bucket, row, transfer.signal);
          if (!artifact) {
            return await privateJson(reply).send(manifest);
          }
          const index = controllerSavedArtifactParamsSchema.parse(request.params).index;
          const file = manifest.files[index];
          if (!file) {
            throw new ApiError(404, 'NOT_FOUND', 'Saved grade artifact not found.');
          }
          const body = await store.readVerified(
            {
              bucket,
              key: `${row.prefix}/objects/${file.sha256}`,
              bytes: file.bytes,
              sha256: file.sha256,
            },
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

/** The parent result for the baseline, else the (historical) trial result. */
const loadExecutionResult = (routes: ResultRoutes, request: ResultRequest, historical: boolean) =>
  routes.withTenant(request, async (client, org) => {
    const params = await executionParams(routes, request);
    const baseline = savedResultQuerySchema.parse(request.query).baseline;
    if (!historical) {
      const parent = await readControllerExecutionResultRow(
        client,
        org.id,
        params.evaluationId,
        params.executionId,
        baseline,
      );
      if (parent) {
        return { kind: 'parent' as const, value: parent };
      }
    }
    const selected = historical ? attemptDownloadParamsSchema.parse(request.params) : null;
    const value = await readControllerResultRow(
      client,
      { org_id: org.id, evaluation_id: params.evaluationId, execution_id: params.executionId },
      selected ? { trial_id: selected.trialId, attempt: selected.attempt } : undefined,
    );
    if (baseline && baseline !== value.ref.sha256) {
      throw new ApiError(404, 'NOT_FOUND', 'Saved evidence not found.');
    }
    return { kind: 'trial' as const, value };
  });

const readExecutionResultCheckpoint = (
  routes: ResultRoutes,
  row: Awaited<ReturnType<typeof loadExecutionResult>>,
  signal: AbortSignal,
) =>
  row.kind === 'parent'
    ? readControllerExecutionCheckpoint(routes.store, routes.bucket, row.value, signal)
    : readControllerResultCheckpoint(
        { store: routes.store, bucket: routes.bucket },
        row.value,
        signal,
      );

const executionResultRoutes = (routes: ResultRoutes, historical: boolean) => {
  const { api, store, bucket } = routes;
  const root = historical ? `${base}/trials/:trialId/attempts/:attempt` : base;
  api.get(`${root}/checkpoint`, { config: { access: 'organization' } }, async (request, reply) => {
    const row = await loadExecutionResult(routes, request, historical);
    const transfer = requestTransferSignal(request, reply);
    try {
      return await privateJson(reply).send(
        await readExecutionResultCheckpoint(routes, row, transfer.signal),
      );
    } finally {
      transfer.close();
    }
  });
  api.get(
    `${root}/artifacts/:index`,
    { config: { access: 'organization' } },
    async (request, reply) => {
      const params = (historical ? attemptArtifactParamsSchema : artifactParamsSchema).parse(
        request.params,
      );
      const row = await loadExecutionResult(routes, request, historical);
      const transfer = requestTransferSignal(request, reply);
      try {
        const manifest = await readExecutionResultCheckpoint(routes, row, transfer.signal);
        const file = manifest.files[params.index];
        if (!file) {
          throw new ApiError(404, 'NOT_FOUND', 'Execution artifact not found.');
        }
        const body =
          'protocol' in manifest && manifest.protocol === 'controller_execution_checkpoint_v1'
            ? Readable.from(Buffer.from(manifest.inline_report_html))
            : await store.readVerified(
                {
                  bucket,
                  key: `${row.value.prefix}/objects/${file.sha256}`,
                  bytes: file.bytes,
                  sha256: file.sha256,
                },
                transfer.signal,
              );
        return await sendArtifactAttachment(
          reply,
          { index: params.index, bytes: file.bytes, sha256: file.sha256 },
          body,
        );
      } finally {
        transfer.close();
      }
    },
  );
};

const reportRoutes = (routes: ResultRoutes) => {
  const { api } = routes;
  api.get(`${base}/report`, { config: { access: 'organization' } }, async (request, reply) => {
    const params = await executionParams(routes, request);
    const { baseline } = savedResultQuerySchema.parse(request.query);
    const row = baseline && (await readParentRow(routes, request, { ...params, baseline }));
    if (!row) {
      throw new ApiError(404, 'NOT_FOUND', 'Report not found.');
    }
    const transfer = requestTransferSignal(request, reply);
    try {
      const file = await readInteractiveReportFile(routes, row, transfer.signal);
      return await privateJson(reply).send({ file });
    } finally {
      transfer.close();
    }
  });
  api.get(
    `${base}/report/files/*`,
    { config: { access: 'organization' } },
    async (request, reply) => {
      const params = await executionParams(routes, request);
      const { baseline } = savedResultQuerySchema.parse(request.query);
      const name = reportFileParamsSchema.parse(request.params)['*'];
      const row = baseline && (await readParentRow(routes, request, { ...params, baseline }));
      if (!row) {
        throw new ApiError(404, 'NOT_FOUND', 'Report not found.');
      }
      const transfer = requestTransferSignal(request, reply);
      try {
        const file = await readInteractiveReportFile(routes, row, transfer.signal);
        if (!file || name !== file.path) {
          throw new ApiError(404, 'NOT_FOUND', 'Report file not found.');
        }
        return await sendInteractiveReportFile(reply, routes, {
          prefix: row.prefix,
          file,
          signal: transfer.signal,
        });
      } finally {
        transfer.close();
      }
    },
  );
};

const resultPageRoute = (routes: ResultRoutes) => {
  const { api, store, bucket } = routes;
  api.get(
    `${base}/result-pages`,
    { config: { access: 'organization' } },
    async (request, reply) => {
      const params = await executionParams(routes, request);
      const query = controllerResultPageQuerySchema.parse(request.query);
      const row = await readParentRow(routes, request, { ...params, baseline: query.baseline });
      if (!row) {
        throw new ApiError(404, 'NOT_FOUND', 'Parent result index not found.');
      }
      const transfer = requestTransferSignal(request, reply);
      try {
        const page = await readControllerResultPage(
          store,
          bucket,
          row,
          query.cursor,
          transfer.signal,
        );
        return await privateJson(reply).send({ checkpoint_sha256: row.ref.sha256, page });
      } finally {
        transfer.close();
      }
    },
  );
};

export const resultRoutes = (
  api: FastifyInstance,
  withTenant: ResultRoutes['withTenant'],
  storage: { store: ResultRoutes['store']; bucket: string },
) => {
  const routes = { api, withTenant, ...storage };
  savedGradeRoutes(routes);
  executionResultRoutes(routes, false);
  executionResultRoutes(routes, true);
  reportRoutes(routes);
  resultPageRoute(routes);
};
