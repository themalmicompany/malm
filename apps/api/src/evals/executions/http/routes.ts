import {
  executionListQuerySchema,
  executionSelectionSchema,
  executionSubmissionSchema,
} from '@malm/eval-contracts';
import { evaluationParamsSchema } from '../../definitions/definitions.schema.ts';
import { listExecutions } from '../history/list.ts';
import { executionOnlyParamsSchema, readExecutionEvaluationId } from '../records.ts';
import { cancelExecution, previewExecution, readExecution } from '../service.ts';
import { submitExecution, type SubmissionRequest } from '../submission.ts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { createObjectStore } from '@malm/object-storage';
import type { evaluationRoutes } from '../../definitions/routes.ts';
import { orgParamsSchema } from '../../../request-handling/request.schema.ts';

type WithTenant = Parameters<typeof evaluationRoutes>[1];

export type ExecutionRoutesContext = {
  withTenant: WithTenant;
  store: ReturnType<typeof createObjectStore>;
  bucket: string;
  traceparent?: (request: FastifyRequest) => string | undefined;
  options?: SubmissionRequest['options'];
};

const root = '/v1/orgs/:orgId';

const submissionRoutes = (
  api: FastifyInstance,
  { withTenant, store, bucket, traceparent, options = {} }: ExecutionRoutesContext,
) => {
  api.post(
    `${root}/evaluations/:evaluationId/executions/preview`,
    { config: { access: 'organization' } },
    async (request) => {
      const body = executionSelectionSchema.parse(request.body);
      const { evaluationId } = evaluationParamsSchema.parse(request.params);
      return withTenant(request, (client, org) =>
        previewExecution(client, org, {
          body,
          evaluationId,
          ...(options.executionModels ? { executionModels: options.executionModels } : {}),
        }),
      );
    },
  );
  api.post(`${root}/executions`, { config: { access: 'organization' } }, async (request, reply) => {
    const body = executionSubmissionSchema.parse(request.body);
    const execution = await submitExecution({
      tenant: (work) => withTenant(request, work),
      store,
      bucket,
      orgId: orgParamsSchema.parse(request.params).orgId,
      evaluationId: body.evaluation_id,
      body,
      acceptedTrace: traceparent?.(request),
      options,
    });
    reply.code(202);
    return execution;
  });
  api.get(`${root}/executions`, { config: { access: 'organization' } }, async (request) => {
    const query = executionListQuerySchema.parse(request.query);
    return withTenant(request, (client, org) =>
      listExecutions(client, org.id, query.evaluation_id, query),
    );
  });
};

const readRoutes = (api: FastifyInstance, withTenant: WithTenant) => {
  const executionParams = async (
    request: Parameters<typeof withTenant>[0],
  ): Promise<{ orgId: string; evaluationId: string; executionId: string }> => {
    const executionId = executionOnlyParamsSchema.parse(request.params).executionId;
    const evaluationId = await withTenant(request, (client, org) =>
      readExecutionEvaluationId(client, org.id, executionId),
    );
    return {
      orgId: orgParamsSchema.parse(request.params).orgId,
      evaluationId,
      executionId,
    };
  };
  api.get(
    `${root}/executions/:executionId`,
    { config: { access: 'organization' } },
    async (request) => {
      const params = await executionParams(request);
      const includeWait = request.headers['malm-execution-wait'] === '1';
      const includeStatus = request.headers['malm-execution-status'] === '1';
      return withTenant(request, (client, org) =>
        readExecution(client, org, { params, includeWait, includeStatus }),
      );
    },
  );
  api.post(
    `${root}/executions/:executionId/cancel`,
    { config: { access: 'organization' } },
    async (request) => {
      const params = await executionParams(request);
      return withTenant(request, (client, org, actor) =>
        cancelExecution(client, org, actor, { params }),
      );
    },
  );
};

export const executionRoutes = (api: FastifyInstance, context: ExecutionRoutesContext) => {
  submissionRoutes(api, context);
  readRoutes(api, context.withTenant);
};
