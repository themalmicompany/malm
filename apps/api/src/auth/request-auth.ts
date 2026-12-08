import type { IncomingHttpHeaders } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { ApiError, type ActorPrincipal } from '@malm/contracts';
import { routeAccessSchema } from '../request-handling/request.schema.ts';
import type { RequestContext } from '../request-handling/request-context.ts';
import type { createTelemetry } from '../observability/telemetry.ts';
import { CLI_ACCESS_TOKEN_PREFIX, isBuiltInCliCredential } from './built-in/cli-token-prefix.ts';

/** Public routes that carry no Malm credential; each sets its own caching below. */
const unauthenticatedAccess = new Set([
  'browser_session',
  'public',
  'oauth_callback',
  'built_in_auth',
  'html_page',
]);

/** Whether an accepted credential is a built-in CLI access token; refuse every other presentation. */
const isCliToken = (secret: string, oauth: boolean) => {
  // An access token with the OAuth header is the only built-in CLI credential a
  // request may carry. Refuse every other presentation here: a built-in
  // credential is never an organization API key.
  const builtInCredential = isBuiltInCliCredential(secret);
  const builtInCliToken = oauth && secret.startsWith(CLI_ACCESS_TOKEN_PREFIX);
  const builtInKey = secret.startsWith('malm_');
  // Every other presentation of a built-in credential is refused above or
  // below: the kind header and the token prefix must agree.
  if (builtInCredential && !builtInCliToken) {
    throw new ApiError(
      401,
      'ORG_AUTH_REQUIRED',
      'This API does not accept built-in CLI login tokens.',
    );
  }
  if (oauth && !builtInCliToken) {
    throw new ApiError(401, 'ORG_AUTH_REQUIRED', 'OAuth login is unavailable for this API.');
  }
  if (!builtInCliToken && !builtInKey) {
    throw new ApiError(
      401,
      'ORG_AUTH_REQUIRED',
      'This API accepts only malm_ organization API keys.',
    );
  }
  return builtInCliToken;
};

/** The bearer secret a request presents and whether it is a built-in CLI access token. */
const presentedCredential = (headers: IncomingHttpHeaders) => {
  const bearer = headers.authorization;
  if (!bearer || !/^Bearer [^\s]+$/u.test(bearer)) {
    throw new ApiError(401, 'ORG_AUTH_REQUIRED', 'An organization API key is required.');
  }
  const kind = headers['malm-credential-type'];
  if (kind !== undefined && kind !== 'oauth') {
    throw new ApiError(401, 'ORG_AUTH_REQUIRED', 'OAuth login is unavailable for this API.');
  }
  const secret = bearer.slice(7);
  return { secret, cliToken: isCliToken(secret, kind === 'oauth') };
};

/** Verify the credential on every public request whose route requires one. */
export const authenticateRequests = (
  publicApi: FastifyInstance,
  verifiers: {
    cli: (token: string) => Promise<ActorPrincipal & { oauth_role: string }>;
    key: (secret: string) => Promise<ActorPrincipal>;
  },
  observed: { telemetry: ReturnType<typeof createTelemetry>; context: RequestContext },
) => {
  const { telemetry, context } = observed;
  publicApi.addHook('onRequest', async (request, reply) => {
    if (!request.routeOptions.url) {
      throw new ApiError(404, 'NOT_FOUND', 'Resource not found.');
    }
    if (unauthenticatedAccess.has(routeAccessSchema.parse(request.routeOptions.config).access)) {
      reply.header('Cache-Control', 'no-store');
      return;
    }
    const { secret, cliToken } = presentedCredential(request.headers);
    const verifier = cliToken ? verifiers.cli : verifiers.key;
    const principal = await telemetry.run(
      cliToken ? 'built_in.verify' : 'built_in.verify_key',
      context.spans.get(request)?.span,
      () => verifier(secret),
    );
    context.principals.set(request, principal);
    reply.header('Cache-Control', 'private, no-store');
  });
};
