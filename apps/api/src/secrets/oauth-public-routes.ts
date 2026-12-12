import type { FastifyInstance } from 'fastify';
import { ApiError } from '@malm/contracts';
import type { Database } from '../database/connection.ts';
import { inOrganization } from '../database/client.ts';
import { secretOAuth } from './oauth.ts';
import { readSecret } from './service.ts';
import type { SecretCipher } from './encryption.ts';

/** The public OAuth client document and the provider callback; neither carries a Malm credential. */
export const secretOAuthPublicRoutes = (
  publicApi: FastifyInstance,
  options: {
    pool: Database;
    secrets: SecretCipher | undefined;
    secretRedirectUri: string | undefined;
    requireAdmin: (organizationId: string, userId: string) => Promise<void>;
  },
) => {
  publicApi.get('/v1/public/oauth-client', { config: { access: 'public' } }, (_request, reply) => {
    if (!options.secretRedirectUri) {
      throw new ApiError(
        503,
        'SECRET_OAUTH_CALLBACK_UNAVAILABLE',
        'The operator must configure the HTTPS OAuth callback.',
      );
    }
    return reply.header('Cache-Control', 'public, max-age=300').send({
      client_id: new URL('/v1/public/oauth-client', options.secretRedirectUri).href,
      client_name: 'Malm',
      redirect_uris: [options.secretRedirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  });
  publicApi.get(
    '/v1/secrets/oauth/callback',
    { exposeHeadRoute: false, config: { access: 'oauth_callback' } },
    async (request, reply) => {
      reply
        .header('Cache-Control', 'no-store')
        .header('Referrer-Policy', 'no-referrer')
        .header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      try {
        if (!options.secrets || !options.secretRedirectUri || request.url.length > 20000) {
          throw new Error('OAuth callback unavailable');
        }
        const service = secretOAuth(options.secrets, options.secretRedirectUri);
        const query = new URL(request.url, 'https://callback.invalid').searchParams;
        const state = service.decodeState(query.get('state') ?? '');
        if (state.built_in_user_id) {
          await options.requireAdmin(state.org_id, state.built_in_user_id);
        }
        const scope = {
          actor: { kind: 'api-key' as const, id: 'oauth-consent' },
          org_id: state.org_id,
        };
        // Read and bind the callback state in one short transaction, exchange
        // the code with no transaction open, then save in a second one. The
        // save is guarded by the row revision and credentials read here.
        const row = await inOrganization(options.pool, scope, async (db) => {
          const row = await readSecret(db, state.org_id, state.id);
          if (row.revision !== state.revision) {
            throw new Error('OAuth revision changed');
          }
          return row;
        });
        await service.complete(
          (work) => inOrganization(options.pool, scope, work, true),
          row,
          query,
        );
        return await reply
          .type('text/plain')
          .send('Secret authorized. Return to the Malm CLI. No evaluation was started.');
      } catch {
        return reply
          .code(400)
          .type('text/plain')
          .send(
            'Authorization was not completed. Return to Malm, check the secret and authorize again. No evaluation was started.',
          );
      }
    },
  );
};
