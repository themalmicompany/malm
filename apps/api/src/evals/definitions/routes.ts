import type { FastifyRequest, FastifyInstance } from 'fastify';
import type { Transaction } from '../../database/connection.ts';
import type { Actor, Organization } from '@malm/contracts';
import {
  evaluationWriteSchema,
  evaluationUpdateSchema,
  evaluationListQuerySchema,
} from '@malm/eval-contracts';
import { evaluationParamsSchema, encodedCursorSchema } from './definitions.schema.ts';
import { createEval, listEvals, readEval, updateEval } from './service.ts';

export const evaluationRoutes = (
  api: FastifyInstance,
  withTenant: <T>(
    request: FastifyRequest,
    work: (client: Transaction, org: Organization, actor: Actor) => Promise<T>,
  ) => Promise<T>,
) => {
  api.get('/v1/orgs/:orgId', { config: { access: 'organization' } }, (request) =>
    withTenant(request, (_client, org) => Promise.resolve(org)),
  );
  api.post(
    '/v1/orgs/:orgId/evaluations',
    { config: { access: 'organization' } },
    async (request, reply) => {
      const body = evaluationWriteSchema.parse(request.body);
      const result = await withTenant(request, (client, org, actor) =>
        createEval(client, { org, actor }, body),
      );
      reply.code(201);
      return result;
    },
  );
  api.get('/v1/orgs/:orgId/evaluations', { config: { access: 'organization' } }, (request) => {
    const { limit, cursor } = evaluationListQuerySchema.parse(request.query);
    const after = cursor ? encodedCursorSchema.parse(cursor) : null;
    return withTenant(request, (client, org) => listEvals(client, org.id, { limit, after }));
  });
  api.get(
    '/v1/orgs/:orgId/evaluations/:evaluationId',
    { config: { access: 'organization' } },
    (request) => {
      const { evaluationId } = evaluationParamsSchema.parse(request.params);
      return withTenant(request, (client, org) => readEval(client, org.id, evaluationId));
    },
  );
  api.put(
    '/v1/orgs/:orgId/evaluations/:evaluationId',
    { config: { access: 'organization' } },
    (request) => {
      const { evaluationId } = evaluationParamsSchema.parse(request.params);
      const body = evaluationUpdateSchema.parse(request.body);
      return withTenant(request, (client, org) =>
        updateEval(client, { orgId: org.id, id: evaluationId }, body),
      );
    },
  );
};
