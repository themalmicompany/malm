import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiError, apiKeyCreateSchema, apiKeyParamsSchema } from '@malm/contracts';
import type {
  Actor,
  ActorPrincipal,
  ApiKeyCreated,
  ApiKeyList,
  Organization,
} from '@malm/contracts';
import type { Transaction } from '../../database/connection.ts';

/** The request principal fields the guard needs to tell a user from a key. */
export type ApiKeyRequestPrincipal = ActorPrincipal & {
  oauth_role?: string;
};

/** Server-side key management from `createBuiltInAuth`. */
export type OrganizationApiKeys = {
  create: (organizationId: string, userId: string, name: string) => Promise<ApiKeyCreated>;
  list: (organizationId: string) => Promise<ApiKeyList>;
  revoke: (organizationId: string, keyId: string) => Promise<void>;
};

/**
 * Product API routes for organization API keys. Built-in only: the routes are
 * registered only when built-in identity is configured, and the guard refuses
 * every principal that is not a built-in CLI-token admin. An organization API
 * key principal carries no `oauth_role`, so it cannot mint or revoke keys.
 */
export const organizationApiKeyRoutes = (
  api: FastifyInstance,
  withTenant: <T>(
    request: FastifyRequest,
    work: (client: Transaction, org: Organization, actor: Actor) => Promise<T>,
  ) => Promise<T>,
  manage: OrganizationApiKeys,
  principalOf: (request: FastifyRequest) => ApiKeyRequestPrincipal | undefined,
) => {
  const root = '/v1/orgs/:orgId/api-keys';

  /** The built-in user id behind the caller, after every admin check passes. */
  const requireBuiltInAdmin = (request: FastifyRequest): string => {
    const principal = principalOf(request);
    if (!principal?.oauth_role) {
      throw new ApiError(
        403,
        'ORG_ADMIN_REQUIRED',
        'Only a signed-in organization admin can manage API keys.',
      );
    }
    if (principal.oauth_role !== 'org:admin') {
      throw new ApiError(
        403,
        'ORG_ADMIN_REQUIRED',
        'An organization admin must perform this action.',
      );
    }
    return principal.actor.id;
  };

  api.post(root, { config: { access: 'organization_admin' } }, async (request, reply) => {
    const userId = requireBuiltInAdmin(request);
    const input = apiKeyCreateSchema.parse(request.body);
    const created = await withTenant(request, (_client, org) =>
      manage.create(org.id, userId, input.name),
    );
    return reply.code(201).send(created);
  });

  api.get(root, { config: { access: 'organization_admin' } }, async (request) => {
    requireBuiltInAdmin(request);
    return withTenant(request, (_client, org) => manage.list(org.id));
  });

  api.delete(
    `${root}/:keyId`,
    { config: { access: 'organization_admin' } },
    async (request, reply) => {
      requireBuiltInAdmin(request);
      const { keyId } = apiKeyParamsSchema.parse(request.params);
      await withTenant(request, (_client, org) => manage.revoke(org.id, keyId));
      return reply.code(204).send();
    },
  );
};
