import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Transaction } from '../database/connection.ts';
import {
  ApiError,
  connectionCreateSchema,
  connectionParamsSchema,
  connectionReplaceSchema,
  connectionChangeSchema,
  connectionOAuthStartSchema,
} from '@malm/contracts';
import type { evaluationRoutes } from '../evals/definitions/routes.ts';
import type { ConnectionCipher } from './encryption.ts';
import {
  createConnection,
  changeConnection,
  readConnection,
  listConnections,
  connectionMetadata,
} from './service.ts';
import { connectionOAuth } from './oauth.ts';
import type { OAuthActor } from './oauth-consent.ts';

type Tenant = Parameters<typeof evaluationRoutes>[1];
type ConnectionRouteOptions = {
  cipher?: ConnectionCipher | undefined;
  redirectUri?: string | undefined;
  actor?: ((request: FastifyRequest) => OAuthActor | undefined) | undefined;
};
const root = '/v1/orgs/:orgId/connections';

const oauthRoutes = (
  api: FastifyInstance,
  tenant: Tenant,
  {
    redirectUri,
    actor,
    requireCipher,
  }: Omit<ConnectionRouteOptions, 'cipher'> & {
    requireCipher: () => ConnectionCipher;
  },
) => {
  for (const action of ['authorize', 'poll'] as const) {
    api.post(
      `${root}/:connectionId/oauth/${action}`,
      { config: { access: 'organization_admin' } },
      async (request) => {
        const { expected_revision } = connectionOAuthStartSchema.parse(request.body);
        const id = connectionParamsSchema.parse(request.params).connectionId;
        // Read and revision-check in one short transaction, then call the
        // provider with no transaction open before persisting in a second one.
        const row = await tenant(request, async (db, org) => {
          const row = await readConnection(db, org.id, id);
          if (row.revision !== expected_revision) {
            throw new ApiError(
              409,
              'CONNECTION_CHANGED',
              'The connection revision changed. Read metadata before authorizing.',
            );
          }
          return row;
        });
        const service = connectionOAuth(requireCipher(), redirectUri);
        const write = <T>(work: (tx: Transaction, org: { id: string }) => Promise<T>) =>
          tenant(request, work);
        return action === 'authorize'
          ? service.start(write, row, actor?.(request))
          : service.complete(write, row);
      },
    );
  }
};

export const connectionRoutes = (
  api: FastifyInstance,
  tenant: Tenant,
  { cipher, redirectUri, actor }: ConnectionRouteOptions,
) => {
  const requireCipher = () => {
    if (!cipher) {
      throw new ApiError(
        503,
        'CONNECTION_UNAVAILABLE',
        'Customer connections are not configured. Ask the operator to mount the protected encryption key file.',
      );
    }
    return cipher;
  };
  api.get(root, { config: { access: 'organization' } }, (request) =>
    tenant(request, (db, org) => listConnections(db, org.id)),
  );
  api.get(`${root}/:connectionId`, { config: { access: 'organization' } }, (request) =>
    tenant(request, async (db, org) =>
      connectionMetadata(
        await readConnection(db, org.id, connectionParamsSchema.parse(request.params).connectionId),
      ),
    ),
  );
  api.post(root, { config: { access: 'organization_admin' } }, async (request, reply) => {
    const input = connectionCreateSchema.parse(request.body);
    const result = await tenant(request, (db, org) =>
      createConnection(db, { orgId: org.id, input, cipher: requireCipher() }),
    );
    return reply.code(201).send(result);
  });
  const writeOptions = { config: { access: 'organization_admin' as const } };
  const write = (method: 'PUT' | 'DELETE') =>
    api.route({
      method,
      url: `${root}/:connectionId`,
      ...writeOptions,
      handler: (request) => {
        const input = (method === 'PUT' ? connectionReplaceSchema : connectionChangeSchema).parse(
          request.body,
        );
        const id = connectionParamsSchema.parse(request.params).connectionId;
        return tenant(request, (db, org) =>
          changeConnection(db, { orgId: org.id, id, input, cipher: requireCipher() }),
        );
      },
    });
  write('PUT');
  write('DELETE');
  oauthRoutes(api, tenant, { redirectUri, actor, requireCipher });
};
