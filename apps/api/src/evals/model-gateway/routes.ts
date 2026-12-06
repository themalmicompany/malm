import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Transaction } from '../../database/connection.ts';
import type { Actor, Organization } from '@malm/contracts';
import { ApiError } from '@malm/contracts';
import { priceQuerySchema, usageQuerySchema } from '@malm/eval-contracts';
import { listModelPrices, readModelUsage } from './queries.ts';

export const modelUsageRoutes = (
  api: FastifyInstance,
  withTenant: <T>(
    request: FastifyRequest,
    work: (db: Transaction, org: Organization, actor: Actor) => Promise<T>,
  ) => Promise<T>,
) => {
  api.get('/v1/orgs/:orgId/models', { config: { access: 'organization' } }, (request) => {
    const query = priceQuerySchema.parse(request.query);
    return withTenant(request, (db) => listModelPrices(db, query));
  });
  api.get('/v1/orgs/:orgId/usage', { config: { access: 'organization' } }, (request) => {
    const parsed = usageQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new ApiError(
        400,
        'USAGE_RANGE_INVALID',
        'Provide from/to UTC timestamps with a positive interval of at most 31 days.',
      );
    }
    return withTenant(request, (db, org) => readModelUsage(db, org.id, parsed.data));
  });
};
