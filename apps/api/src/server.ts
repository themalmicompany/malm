import Fastify, { LogController } from 'fastify';
import { sql } from 'drizzle-orm';
import { ZodError } from 'zod';
import { compareCliVersions, parseCliVersion } from './cli-version.ts';
import { cliVersionSchema } from './cli-version.schema.ts';
import type { Actor, ActorPrincipal, Organization } from '@malm/contracts';
import type { Database, Transaction } from './database/connection.ts';
import type { FastifyRequest, FastifyServerOptions } from 'fastify';
import { checkRuntimeRole, inOrganization } from './database/client.ts';
import {
  CLI_ACCESS_TOKEN_PREFIX,
  isBuiltInCliCredential,
} from './auth/built-in/cli-token-prefix.ts';
import { postgresUpMetric } from './operations/dependency-metrics.ts';
import {
  accountIdentitySchema,
  ApiError,
  apiErrorResponse,
  cliVersionUnsupportedCode,
} from '@malm/contracts';
import {
  routeAccessSchema,
  httpStatusSchema,
  orgParamsSchema,
  requestScopeSchema,
} from './request-handling/request.schema.ts';
import type { Span } from '@opentelemetry/api';
import { createTelemetry } from './observability/telemetry.ts';
import { evaluationRoutes } from './evals/definitions/routes.ts';
import { modelUsageRoutes } from './evals/model-gateway/routes.ts';
import { inputRoutes } from './evals/inputs/routes.ts';
import { executionRoutes } from './evals/executions/http/routes.ts';
import { analysisRoutes } from './evals/analysis/routes.ts';
import { resultRoutes } from './evals/results/http/routes.ts';
import { savedActionRoutes } from './evals/executions/saved/routes.ts';
import { attemptHistoryRoutes } from './evals/executions/history/routes.ts';
import { ObjectStoreError, type createObjectStore } from '@malm/object-storage';
import { publicationRoutes } from './evals/publication/routes.ts';
import { connectionOAuth } from './connections/oauth.ts';
import { readConnection } from './connections/service.ts';
import { connectionRoutes } from './connections/routes.ts';
import type { ConnectionCipher } from './connections/encryption.ts';
import { publicPublicationRoutes } from './evals/publication/public.ts';
import type { BrowserReportAccess } from './auth/built-in/browser-session.ts';
import {
  browserAnalysisApiPath,
  browserReportApiPath,
  browserReportRoutes,
} from './evals/results/http/browser-report.ts';
import { sendDevicePage } from './auth/built-in/device-page.ts';
import { sendSignInPage } from './auth/built-in/sign-in-page.ts';
import { sendResetPasswordPage } from './auth/built-in/reset-password-page.ts';
import { sendAcceptInvitationPage } from './auth/built-in/accept-invitation-page.ts';
import { sendMembersPage } from './auth/built-in/members-page.ts';
import {
  organizationApiKeyRoutes,
  type OrganizationApiKeys,
} from './auth/built-in/api-key-routes.ts';

/** The built-in HTML pages are GET-only and each is pinned to one path below. */
const htmlPagePaths = new Set([
  '/device',
  '/sign-in',
  '/reset-password',
  '/accept-invitation',
  '/members',
]);

type RequestPrincipal = ActorPrincipal & {
  oauth_role?: string;
};

export const buildServers = async (options: {
  pool: Database;
  connections?: ConnectionCipher;
  connectionRedirectUri?: string;
  /** Verified organization API key from the built-in identity service. */
  verifyBuiltInApiKey: (secret: string) => Promise<ActorPrincipal>;
  /**
   * The built-in identity service's CLI login credentials. A
   * `malm-credential-type: oauth` request whose token starts with the built-in
   * access prefix is verified here.
   */
  builtInCli: {
    verify: (token: string) => Promise<ActorPrincipal & { oauth_role: string }>;
    userIdentity: (userId: string) => Promise<{ email?: string }>;
    requireAdmin: (organizationId: string, userId: string) => Promise<void>;
  };
  builtInAuth: {
    handler: (request: Request) => Promise<Response>;
    /** Origins `/sign-in` may return to after a successful sign-in. */
    signInOrigins?: string[];
  };
  /** Built-in organization API-key management. */
  builtInApiKeys: OrganizationApiKeys;
  minimumCliVersion?: string;
  logger?: FastifyServerOptions['logger'];
  telemetry?: ReturnType<typeof createTelemetry>;
  storage?: { store: ReturnType<typeof createObjectStore>; bucket: string };
  publication?: {
    bucket: string;
    resolveSecrets?: NonNullable<Parameters<typeof publicationRoutes>[5]['resolveSecrets']>;
  };
  localPlanSecrets?: boolean;
  executionModels?: readonly string[];
  reviewModels?: readonly string[];
  browserReport?: BrowserReportAccess;
}) => {
  const minimumCliVersion =
    options.minimumCliVersion === undefined
      ? undefined
      : cliVersionSchema.parse(options.minimumCliVersion);
  const minimumCliVersionParts =
    minimumCliVersion === undefined ? undefined : parseCliVersion(minimumCliVersion);
  await checkRuntimeRole(options.pool);
  const telemetry = options.telemetry ?? createTelemetry();
  const spans = new WeakMap<FastifyRequest, { span: Span; started: number }>();
  const principals = new WeakMap<FastifyRequest, RequestPrincipal>();
  const finishRequest = (
    request: FastifyRequest,
    status: number,
    outcome: 'completed' | 'aborted' | 'timeout',
  ) => {
    const observation = spans.get(request);
    if (!observation) {
      return;
    }
    spans.delete(request);
    const method = ['GET', 'POST', 'PUT', 'HEAD', 'DELETE', 'PATCH', 'OPTIONS'].includes(
      request.method,
    )
      ? request.method
      : 'OTHER';
    const route = request.routeOptions.url ?? 'unmatched';
    const duration_ms = performance.now() - observation.started;
    const principal = principals.get(request);
    const scope = requestScopeSchema.safeParse(request.params);
    if (scope.success) {
      observation.span.setAttributes({
        ...(scope.data.orgId ? { 'malm.organization.id': scope.data.orgId } : {}),
        ...(scope.data.evaluationId ? { 'malm.evaluation.id': scope.data.evaluationId } : {}),
        ...(scope.data.executionId ? { 'malm.execution.id': scope.data.executionId } : {}),
      });
    }
    telemetry.finish(observation.span, method, route, status, { duration_ms, outcome });
    request.log.info({
      timestamp: new Date().toISOString(),
      severity: 'INFO',
      service_name: 'malm-api',
      service_version: process.env['OTEL_SERVICE_VERSION'] ?? 'development',
      ...(scope.success
        ? {
            organization_id: scope.data.orgId,
            evaluation_id: scope.data.evaluationId,
            execution_id: scope.data.executionId,
          }
        : {}),
      actor_kind: principal ? principal.actor.kind : 'anonymous',
      actor_id: principal ? principal.actor.id : undefined,
      event: 'http_request',
      trace_id: observation.span.spanContext().traceId,
      span_id: observation.span.spanContext().spanId,
      method,
      route,
      status,
      outcome,
      duration_ms,
      request_id: request.id,
    });
  };
  const makeServer = (listener: 'public' | 'private') => {
    const app = Fastify({
      requestTimeout: 0,
      routerOptions: { maxParamLength: 128 },
      logger: options.logger ?? false,
      logController: new LogController({ disableRequestLogging: true }),
      trustProxy: false,
    });
    app.addHook('onRoute', (route) => {
      const { access } = routeAccessSchema.parse(route.config);
      if (
        (listener === 'private' && access !== 'internal') ||
        (listener === 'public' && access === 'internal') ||
        (access === 'oauth_callback' &&
          (route.url !== '/v1/connections/oauth/callback' || route.method !== 'GET')) ||
        (access === 'browser_session' &&
          (![browserReportApiPath, browserAnalysisApiPath].includes(route.url) ||
            route.method !== 'GET')) ||
        (access === 'built_in_auth' &&
          (route.url !== '/api/auth/*' ||
            ![route.method].flat().every((method) => ['GET', 'POST'].includes(method)))) ||
        (access === 'html_page' &&
          (!htmlPagePaths.has(route.url) ||
            ![route.method].flat().every((method) => method === 'GET'))) ||
        (access === 'public' &&
          (!route.url.startsWith('/v1/public/') ||
            ![route.method].flat().every((method) => ['GET', 'HEAD'].includes(method))))
      ) {
        throw new Error('Route access does not match its listener and public projection boundary.');
      }
    });
    app.setErrorHandler((error, request, reply) => {
      const parsed = httpStatusSchema.safeParse(error);
      const nativeStatus = parsed.success ? parsed.data.statusCode : 0;
      const status =
        error instanceof ObjectStoreError &&
        ['object_size_mismatch', 'object_hash_mismatch', 'object_conflict'].includes(error.code)
          ? 409
          : error instanceof ApiError
            ? error.status
            : error instanceof ZodError
              ? 400
              : [400, 413, 415, 429].includes(nativeStatus)
                ? nativeStatus
                : 503;
      const code =
        error instanceof ObjectStoreError
          ? error.code.toUpperCase()
          : error instanceof ApiError
            ? error.code
            : status === 400
              ? 'INVALID_REQUEST'
              : status === 413
                ? 'PAYLOAD_TOO_LARGE'
                : status === 429
                  ? 'RATE_LIMITED'
                  : status === 415
                    ? 'UNSUPPORTED_MEDIA_TYPE'
                    : 'SERVICE_UNAVAILABLE';
      if (status === 429) {
        reply.header('Retry-After', '1');
      }
      const principal = principals.get(request);
      request.log.info({
        event: 'request_rejected',
        code,
        request_id: request.id,
        status,
        actor_kind: principal ? principal.actor.kind : 'anonymous',
        actor_id: principal ? principal.actor.id : undefined,
        org_id: principal ? principal.org_id : undefined,
        ...(code === 'ORG_IDENTITY_UNAVAILABLE' && error instanceof ApiError && error.cause
          ? { identity_cause: error.cause }
          : {}),
      });
      reply
        .code(status)
        .send(
          apiErrorResponse(
            error instanceof Error ? error : new Error(),
            status,
            code,
            request.id,
            ['GET', 'HEAD'].includes(request.method),
          ),
        );
    });
    app.addHook('onRequest', (request, reply, done) => {
      const method = ['GET', 'POST', 'PUT', 'HEAD', 'DELETE', 'PATCH', 'OPTIONS'].includes(
        request.method,
      )
        ? request.method
        : 'OTHER';
      spans.set(request, {
        started: performance.now(),
        span: telemetry.start(
          method,
          request.routeOptions.url ?? 'unmatched',
          request.headers['traceparent'],
        ),
      });
      reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) {
          finishRequest(request, 499, 'aborted');
        }
      });
      done();
    });
    app.addHook('onResponse', (request, reply, done) => {
      finishRequest(request, reply.statusCode, 'completed');
      done();
    });
    app.addHook('onRequestAbort', (request, done) => {
      finishRequest(request, 499, 'aborted');
      done();
    });
    app.addHook('onTimeout', (request, _reply, done) => {
      finishRequest(request, 504, 'timeout');
      done();
    });
    return app;
  };
  const publicApi = makeServer('public');
  const privateApi = makeServer('private');
  if (minimumCliVersion !== undefined && minimumCliVersionParts !== undefined) {
    const exemptAccess = new Set([
      'internal',
      'public',
      'oauth_callback',
      'browser_session',
      'built_in_auth',
      'html_page',
    ]);
    publicApi.addHook('onRequest', (request, _reply, done) => {
      if (
        !request.routeOptions.url ||
        exemptAccess.has(routeAccessSchema.parse(request.routeOptions.config).access)
      ) {
        done();
        return;
      }
      const header = request.headers['malm-cli-version'];
      const headerValue = typeof header === 'string' ? header : undefined;
      const requestVersion = headerValue === undefined ? undefined : parseCliVersion(headerValue);
      if (
        headerValue !== undefined &&
        requestVersion !== undefined &&
        compareCliVersions(requestVersion, minimumCliVersionParts) < 0
      ) {
        done(
          new ApiError(
            426,
            cliVersionUnsupportedCode,
            `The Malm CLI ${headerValue} is older than the minimum supported version ${minimumCliVersion}.`,
            {
              hint: `Install Malm CLI ${minimumCliVersion} or later.`,
              details: {
                cli_version: headerValue,
                minimum_cli_version: minimumCliVersion,
              },
            },
          ),
        );
        return;
      }
      done();
    });
  }
  publicApi.addHook('onRequest', async (request, reply) => {
    if (!request.routeOptions.url) {
      throw new ApiError(404, 'NOT_FOUND', 'Resource not found.');
    }
    const access = routeAccessSchema.parse(request.routeOptions.config).access;
    if (access === 'browser_session') {
      reply.header('Cache-Control', 'no-store');
      return;
    }
    if (
      access === 'public' ||
      access === 'oauth_callback' ||
      access === 'built_in_auth' ||
      access === 'html_page'
    ) {
      reply.header('Cache-Control', 'no-store');
      return;
    }
    const bearer = request.headers.authorization;
    if (!bearer || !/^Bearer [^\s]+$/u.test(bearer)) {
      throw new ApiError(401, 'ORG_AUTH_REQUIRED', 'An organization API key is required.');
    }
    const kind = request.headers['malm-credential-type'];
    if (kind !== undefined && kind !== 'oauth') {
      throw new ApiError(401, 'ORG_AUTH_REQUIRED', 'OAuth login is unavailable for this API.');
    }
    const secret = bearer.slice(7);
    // An access token with the OAuth header is the only built-in CLI credential a
    // request may carry. Refuse every other presentation here: a built-in
    // credential is never an organization API key.
    const builtInCredential = isBuiltInCliCredential(secret);
    const builtInCliToken = kind === 'oauth' && secret.startsWith(CLI_ACCESS_TOKEN_PREFIX);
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
    if (kind === 'oauth' && !builtInCliToken) {
      throw new ApiError(401, 'ORG_AUTH_REQUIRED', 'OAuth login is unavailable for this API.');
    }
    if (!builtInCliToken && !builtInKey) {
      throw new ApiError(
        401,
        'ORG_AUTH_REQUIRED',
        'This API accepts only malm_ organization API keys.',
      );
    }
    const verifier = builtInCliToken ? options.builtInCli.verify : options.verifyBuiltInApiKey;
    const principal = await telemetry.run(
      builtInCliToken ? 'built_in.verify' : 'built_in.verify_key',
      spans.get(request)?.span,
      () => verifier(secret),
    );
    principals.set(request, principal);
    reply.header('Cache-Control', 'private, no-store');
  });
  const handler = options.builtInAuth.handler;
  const signInOrigins = options.builtInAuth.signInOrigins ?? [];
  publicApi.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    exposeHeadRoute: false,
    bodyLimit: 64 * 1024,
    config: { access: 'built_in_auth' },
    handler: async (request, reply) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (name === 'x-forwarded-for' || name === 'x-real-ip') {
          continue;
        }
        for (const item of value === undefined ? [] : [value].flat()) {
          headers.append(name, item);
        }
      }
      headers.set('x-forwarded-for', request.ip);
      const response = await handler(
        new Request(new URL(request.url, 'http://localhost'), {
          method: request.method,
          headers,
          ...(request.body === undefined
            ? {}
            : {
                body:
                  typeof request.body === 'string' ? request.body : JSON.stringify(request.body),
              }),
        }),
      );
      reply.status(response.status);
      response.headers.forEach((value, key) => {
        if (key !== 'set-cookie' && key !== 'content-length') {
          reply.header(key, value);
        }
      });
      const setCookies = response.headers.getSetCookie();
      if (setCookies.length) {
        reply.header('set-cookie', setCookies);
      }
      return reply.send(response.body ? await response.text() : null);
    },
  });
  publicApi.get(
    '/device',
    { exposeHeadRoute: false, config: { access: 'html_page' } },
    (_request, reply) => sendDevicePage(reply),
  );
  publicApi.get(
    '/sign-in',
    { exposeHeadRoute: false, config: { access: 'html_page' } },
    (_request, reply) => sendSignInPage(reply, signInOrigins),
  );
  publicApi.get(
    '/reset-password',
    { exposeHeadRoute: false, config: { access: 'html_page' } },
    (_request, reply) => sendResetPasswordPage(reply),
  );
  publicApi.get(
    '/accept-invitation',
    { exposeHeadRoute: false, config: { access: 'html_page' } },
    (_request, reply) => sendAcceptInvitationPage(reply),
  );
  publicApi.get(
    '/members',
    { exposeHeadRoute: false, config: { access: 'html_page' } },
    (_request, reply) => sendMembersPage(reply),
  );
  const withTenant = async <T>(
    request: FastifyRequest,
    work: (client: Transaction, org: Organization, actor: Actor) => Promise<T>,
  ): Promise<T> => {
    const principal = principals.get(request);
    if (!principal) {
      throw new ApiError(401, 'ORG_AUTH_REQUIRED', 'An organization API key is required.');
    }
    return telemetry.run('database.organization', spans.get(request)?.span, () =>
      inOrganization(
        options.pool,
        principal,
        async (client, org) => {
          const params = orgParamsSchema.parse(request.params);
          if (params.orgId !== org.id) {
            throw new ApiError(404, 'NOT_FOUND', 'Resource not found.');
          }
          if (
            routeAccessSchema.parse(request.routeOptions.config).access === 'organization_admin' &&
            principal.oauth_role &&
            principal.oauth_role !== 'org:admin'
          ) {
            throw new ApiError(
              403,
              'ORG_ADMIN_REQUIRED',
              'An organization admin must perform this action.',
            );
          }
          return work(client, org, principal.actor);
        },
        request.method !== 'GET',
      ),
    );
  };
  publicApi.get('/v1/me', { config: { access: 'identity' } }, async (request) => {
    const principal = principals.get(request);
    if (!principal) {
      throw new ApiError(401, 'ORG_AUTH_REQUIRED', 'An organization API key is required.');
    }
    const org = await inOrganization(options.pool, principal, (_client, org) =>
      Promise.resolve(org),
    );
    const actor = principal.actor;
    const organization = {
      ...org,
      ...(principal.organization_name ? { name: principal.organization_name } : {}),
    };
    if (actor.kind === 'api-key') {
      return accountIdentitySchema.parse({ actor, organization });
    }
    const identity = { actor, organization };
    if (request.headers['malm-identity-details'] !== '1') {
      return accountIdentitySchema.parse(identity);
    }
    // The user lookup is opt-in and runs after the tenant transaction: older strict
    // CLI parsers reject the extra fields they never requested.
    const user = await options.builtInCli.userIdentity(actor.id).catch(() => ({}));
    return accountIdentitySchema.parse({ ...identity, role: principal.oauth_role, ...user });
  });
  connectionRoutes(
    publicApi,
    withTenant,
    options.connections,
    options.connectionRedirectUri,
    (request) => {
      const principal = principals.get(request);
      if (!principal?.oauth_role) {
        return undefined;
      }
      return {
        id: principal.actor.id,
      };
    },
  );
  organizationApiKeyRoutes(publicApi, withTenant, options.builtInApiKeys, (request) =>
    principals.get(request),
  );
  publicApi.get('/v1/public/oauth-client', { config: { access: 'public' } }, (_request, reply) => {
    if (!options.connectionRedirectUri) {
      throw new ApiError(
        503,
        'CONNECTION_OAUTH_CALLBACK_UNAVAILABLE',
        'The operator must configure the HTTPS OAuth callback.',
      );
    }
    return reply.header('Cache-Control', 'public, max-age=300').send({
      client_id: new URL('/v1/public/oauth-client', options.connectionRedirectUri).href,
      client_name: 'Malm',
      redirect_uris: [options.connectionRedirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  });
  publicApi.get(
    '/v1/connections/oauth/callback',
    { exposeHeadRoute: false, config: { access: 'oauth_callback' } },
    async (request, reply) => {
      reply
        .header('Cache-Control', 'no-store')
        .header('Referrer-Policy', 'no-referrer')
        .header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      try {
        if (!options.connections || !options.connectionRedirectUri || request.url.length > 20000) {
          throw new Error('OAuth callback unavailable');
        }
        const service = connectionOAuth(options.connections, options.connectionRedirectUri);
        const query = new URL(request.url, 'https://callback.invalid').searchParams;
        const state = service.decodeState(query.get('state') ?? '');
        if (state.built_in_user_id) {
          await options.builtInCli.requireAdmin(state.org_id, state.built_in_user_id);
        }
        const scope = {
          actor: { kind: 'api-key' as const, id: 'oauth-consent' },
          org_id: state.org_id,
        };
        // Read and bind the callback state in one short transaction, exchange
        // the code with no transaction open, then save in a second one. The
        // save is guarded by the row revision and credentials read here.
        const row = await inOrganization(options.pool, scope, async (db) => {
          const row = await readConnection(db, state.org_id, state.id);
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
          .send('Connection authorized. Return to the Malm CLI. No evaluation was started.');
      } catch {
        return reply
          .code(400)
          .type('text/plain')
          .send(
            'Authorization was not completed. Return to Malm, check the connection and authorize again. No evaluation was started.',
          );
      }
    },
  );
  evaluationRoutes(publicApi, withTenant);
  modelUsageRoutes(publicApi, withTenant);
  attemptHistoryRoutes(publicApi, withTenant);
  if (options.storage) {
    if (options.publication) {
      publicationRoutes(
        publicApi,
        withTenant,
        options.storage.store,
        options.storage.bucket,
        options.publication.bucket,
        {
          ...(options.publication.resolveSecrets
            ? { resolveSecrets: options.publication.resolveSecrets }
            : {}),
          purge: () => Promise.resolve(),
          traceparent: (request) => telemetry.traceparent(spans.get(request)?.span),
        },
      );
      publicPublicationRoutes(
        publicApi,
        options.pool,
        options.storage.store,
        options.publication.bucket,
      );
    }
    inputRoutes(publicApi, withTenant, options.storage.store, options.storage.bucket);
    resultRoutes(publicApi, withTenant, options.storage.store, options.storage.bucket);
    if (options.browserReport) {
      browserReportRoutes(publicApi, {
        ...options.browserReport,
        pool: options.pool,
        store: options.storage.store,
        bucket: options.storage.bucket,
        reportActor: (request, actor) => {
          principals.set(request, {
            actor: { kind: 'user', id: actor.user_id },
            org_id: actor.org_id,
            oauth_role: actor.role,
          });
        },
      });
    }
    analysisRoutes(
      publicApi,
      withTenant,
      options.storage.store,
      options.storage.bucket,
      options.browserReport,
      options.reviewModels,
    );
    executionRoutes(
      publicApi,
      withTenant,
      options.storage.store,
      options.storage.bucket,
      (request) => telemetry.traceparent(spans.get(request)?.span),
      {
        localPlanSecrets: options.localPlanSecrets === true,
        ...(options.executionModels ? { executionModels: options.executionModels } : {}),
        ...(options.reviewModels ? { reviewModels: options.reviewModels } : {}),
      },
    );
    savedActionRoutes(
      publicApi,
      withTenant,
      options.storage.store,
      options.storage.bucket,
      (request) => telemetry.traceparent(spans.get(request)?.span),
    );
  }
  privateApi.get('/health/live', { config: { access: 'internal' } }, () => ({ status: 'alive' }));
  privateApi.get('/health/ready', { config: { access: 'internal' } }, async () => {
    await checkRuntimeRole(options.pool);
    return { status: 'ready' };
  });
  privateApi.get('/metrics', { config: { access: 'internal' } }, async (_request, reply) =>
    reply
      .type('text/plain')
      .send(
        `${telemetry.metrics()}${await postgresUpMetric(() => options.pool.execute(sql`SELECT 1`))}`,
      ),
  );
  return { publicApi, privateApi, telemetry };
};
