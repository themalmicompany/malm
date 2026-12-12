import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Transaction } from '../database/connection.ts';
import {
  ApiError,
  secretCreateSchema,
  secretParamsSchema,
  secretReplaceSchema,
  secretChangeSchema,
  secretOAuthStartSchema,
} from '@malm/contracts';
import type { evaluationRoutes } from '../evals/definitions/routes.ts';
import type { SecretCipher } from './encryption.ts';
import { createSecret, changeSecret, readSecret, listSecrets, secretMetadata } from './service.ts';
import { secretOAuth } from './oauth.ts';
import type { OAuthActor } from './oauth-consent.ts';

type Tenant = Parameters<typeof evaluationRoutes>[1];
type SecretRouteOptions = {
  cipher?: SecretCipher | undefined;
  redirectUri?: string | undefined;
  actor?: ((request: FastifyRequest) => OAuthActor | undefined) | undefined;
};
const root = '/v1/orgs/:orgId/secrets';

const oauthRoutes = (
  api: FastifyInstance,
  tenant: Tenant,
  {
    redirectUri,
    actor,
    requireCipher,
  }: Omit<SecretRouteOptions, 'cipher'> & {
    requireCipher: () => SecretCipher;
  },
) => {
  for (const action of ['authorize', 'poll'] as const) {
    api.post(
      `${root}/:secretId/oauth/${action}`,
      { config: { access: 'organization_admin' } },
      async (request) => {
        const { expected_revision } = secretOAuthStartSchema.parse(request.body);
        const id = secretParamsSchema.parse(request.params).secretId;
        // Read and revision-check in one short transaction, then call the
        // provider with no transaction open before persisting in a second one.
        const row = await tenant(request, async (db, org) => {
          const row = await readSecret(db, org.id, id);
          if (row.revision !== expected_revision) {
            throw new ApiError(
              409,
              'SECRET_CHANGED',
              'The secret revision changed. Read metadata before authorizing.',
            );
          }
          return row;
        });
        const service = secretOAuth(requireCipher(), redirectUri);
        const write = <T>(work: (tx: Transaction, org: { id: string }) => Promise<T>) =>
          tenant(request, work);
        return action === 'authorize'
          ? service.start(write, row, actor?.(request))
          : service.complete(write, row);
      },
    );
  }
};

export const secretRoutes = (
  api: FastifyInstance,
  tenant: Tenant,
  { cipher, redirectUri, actor }: SecretRouteOptions,
) => {
  const requireCipher = () => {
    if (!cipher) {
      throw new ApiError(
        503,
        'SECRET_UNAVAILABLE',
        'Customer secrets are not configured. Ask the operator to mount the protected encryption key file.',
      );
    }
    return cipher;
  };
  api.get(root, { config: { access: 'organization' } }, (request) =>
    tenant(request, (db, org) => listSecrets(db, org.id)),
  );
  api.get(`${root}/:secretId`, { config: { access: 'organization' } }, (request) =>
    tenant(request, async (db, org) =>
      secretMetadata(
        await readSecret(db, org.id, secretParamsSchema.parse(request.params).secretId),
      ),
    ),
  );
  api.post(root, { config: { access: 'organization_admin' } }, async (request, reply) => {
    const input = secretCreateSchema.parse(request.body);
    const result = await tenant(request, (db, org) =>
      createSecret(db, { orgId: org.id, input, cipher: requireCipher() }),
    );
    return reply.code(201).send(result);
  });
  const writeOptions = { config: { access: 'organization_admin' as const } };
  const write = (method: 'PUT' | 'DELETE') =>
    api.route({
      method,
      url: `${root}/:secretId`,
      ...writeOptions,
      handler: (request) => {
        const input = (method === 'PUT' ? secretReplaceSchema : secretChangeSchema).parse(
          request.body,
        );
        const id = secretParamsSchema.parse(request.params).secretId;
        return tenant(request, (db, org) =>
          changeSecret(db, {
            orgId: org.id,
            id,
            input,
            replacing: method === 'PUT',
            cipher: requireCipher(),
          }),
        );
      },
    });
  write('PUT');
  write('DELETE');
  oauthRoutes(api, tenant, { redirectUri, actor, requireCipher });
};
