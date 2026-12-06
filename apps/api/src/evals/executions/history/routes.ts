import {
  trialAttemptHistoryQuerySchema,
  trialGradeHistorySchema,
  executionTrialQuerySchema,
} from '@malm/eval-contracts';
import { executionOnlyParamsSchema, readExecutionEvaluationId } from '../records.ts';
import { listExecutionTrials, readExecutionTrial } from './trials.ts';
import { listTrialAttempts, readTrialAttempt } from './attempts.ts';
import {
  trialGradeParamsSchema,
  trialGradeResourceParamsSchema,
  trialHistoryParamsSchema,
} from './attempts.schema.ts';
import { readTrialGrade, readTrialGrades } from './grades.ts';
import type { FastifyInstance } from 'fastify';
import type { evaluationRoutes } from '../../definitions/routes.ts';

export const attemptHistoryRoutes = (
  api: FastifyInstance,
  withTenant: Parameters<typeof evaluationRoutes>[1],
) => {
  const base = '/v1/orgs/:orgId/executions/:executionId';
  const evaluationFor = (request: Parameters<typeof withTenant>[0]) =>
    withTenant(request, (client, org) =>
      readExecutionEvaluationId(
        client,
        org.id,
        executionOnlyParamsSchema.parse(request.params).executionId,
      ),
    );
  api.get(`${base}/trials/:trialId`, { config: { access: 'organization' } }, async (request) => {
    const params = trialHistoryParamsSchema.parse(request.params);
    const evaluationId = await evaluationFor(request);
    return withTenant(request, (client, org) =>
      readExecutionTrial(client, org.id, evaluationId, params.executionId, params.trialId),
    );
  });
  api.get(`${base}/trials`, { config: { access: 'organization' } }, async (request) => {
    const params = trialHistoryParamsSchema.omit({ trialId: true }).parse(request.params);
    const query = executionTrialQuerySchema.parse(request.query);
    const evaluationId = await evaluationFor(request);
    return withTenant(request, (client, org) =>
      listExecutionTrials(client, org.id, evaluationId, params.executionId, query),
    );
  });
  api.get(
    `${base}/trials/:trialId/attempts/:attempt/grades`,
    { config: { access: 'organization' } },
    async (request) => {
      const params = trialGradeParamsSchema.parse(request.params);
      const { cursor, limit } = trialAttemptHistoryQuerySchema.parse(request.query);
      const evaluationId = await evaluationFor(request);
      return withTenant(request, async (client, org) =>
        trialGradeHistorySchema.parse({
          org_id: org.id,
          evaluation_id: evaluationId,
          execution_id: params.executionId,
          trial_id: params.trialId,
          attempt: params.attempt,
          ...(await readTrialGrades(
            client,
            org.id,
            evaluationId,
            params.executionId,
            params.trialId,
            params.attempt,
            cursor,
            limit,
          )),
        }),
      );
    },
  );
  api.get(
    `${base}/trials/:trialId/attempts`,
    { config: { access: 'organization' } },
    async (request) => {
      const params = trialHistoryParamsSchema.parse(request.params);
      const { limit, cursor } = trialAttemptHistoryQuerySchema.parse(request.query);
      const evaluationId = await evaluationFor(request);
      return withTenant(request, (client, org) =>
        listTrialAttempts(client, org, {
          params: { ...params, evaluationId },
          limit,
          cursor,
        }),
      );
    },
  );
  api.get(
    `${base}/trials/:trialId/attempts/:attempt`,
    { config: { access: 'organization' } },
    async (request) => {
      const params = trialGradeParamsSchema.parse(request.params);
      const evaluationId = await evaluationFor(request);
      return withTenant(request, (client, org) =>
        readTrialAttempt(
          client,
          org.id,
          evaluationId,
          params.executionId,
          params.trialId,
          params.attempt,
        ),
      );
    },
  );
  api.get(
    `${base}/trials/:trialId/attempts/:attempt/grades/:gradeId`,
    { config: { access: 'organization' } },
    async (request) => {
      const params = trialGradeResourceParamsSchema.parse(request.params);
      const evaluationId = await evaluationFor(request);
      return withTenant(request, (client, org) =>
        readTrialGrade(
          client,
          org.id,
          evaluationId,
          params.executionId,
          params.trialId,
          params.attempt,
          params.gradeId,
        ),
      );
    },
  );
};
