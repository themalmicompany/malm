import Fastify, { LogController } from 'fastify';
import type { ActorPrincipal } from '@malm/contracts';
import type { Database } from './database/connection.ts';
import type { FastifyInstance, FastifyRequest, FastifyServerOptions } from 'fastify';
import { checkRuntimeRole } from './database/client.ts';
import { internalRoutes } from './operations/internal-routes.ts';
import type { RequestContext } from './request-handling/request-context.ts';
import { assertRouteAccess } from './request-handling/route-access.ts';
import { apiErrorHandler } from './request-handling/error-handler.ts';
import { minimumCliVersionGate } from './request-handling/cli-version-gate.ts';
import { tenantScope } from './request-handling/tenant-scope.ts';
import { createTelemetry } from './observability/telemetry.ts';
import { observeRequests } from './observability/request-telemetry.ts';
import { authenticateRequests } from './auth/request-auth.ts';
import { identityRoute } from './auth/identity-route.ts';
import { builtInAuthRoutes } from './auth/built-in/auth-routes.ts';
import { evaluationRoutes } from './evals/definitions/routes.ts';
import { modelUsageRoutes } from './evals/model-gateway/routes.ts';
import { inputRoutes } from './evals/inputs/routes.ts';
import { executionRoutes } from './evals/executions/http/routes.ts';
import { analysisRoutes } from './evals/analysis/routes.ts';
import { resultRoutes } from './evals/results/http/routes.ts';
import { savedActionRoutes } from './evals/executions/saved/routes.ts';
import { attemptHistoryRoutes } from './evals/executions/history/routes.ts';
import type { createObjectStore } from '@malm/object-storage';
import { publicationRoutes } from './evals/publication/routes.ts';
import { connectionRoutes } from './connections/routes.ts';
import { connectionOAuthPublicRoutes } from './connections/oauth-public-routes.ts';
import type { ConnectionCipher } from './connections/encryption.ts';
import { publicPublicationRoutes } from './evals/publication/public.ts';
import type { BrowserReportAccess } from './auth/built-in/browser-session.ts';
import { browserReportRoutes } from './evals/results/http/browser-report.ts';
import {
  organizationApiKeyRoutes,
  type OrganizationApiKeys,
} from './auth/built-in/api-key-routes.ts';

type ServerOptions = {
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
    resolveSecrets?: NonNullable<Parameters<typeof publicationRoutes>[2]['resolveSecrets']>;
  };
  localPlanSecrets?: boolean;
  executionModels?: readonly string[];
  reviewModels?: readonly string[];
  browserReport?: BrowserReportAccess;
};

const storageRoutes = (
  publicApi: FastifyInstance,
  options: ServerOptions,
  routes: {
    withTenant: ReturnType<typeof tenantScope>;
    traceparent: (request: FastifyRequest) => string | undefined;
    principals: RequestContext['principals'];
  },
) => {
  const { storage, publication } = options;
  if (!storage) {
    return;
  }
  const { withTenant, traceparent } = routes;
  if (publication) {
    publicationRoutes(publicApi, withTenant, {
      store: storage.store,
      privateBucket: storage.bucket,
      publicationBucket: publication.bucket,
      ...(publication.resolveSecrets ? { resolveSecrets: publication.resolveSecrets } : {}),
      purge: () => Promise.resolve(),
      traceparent,
    });
    publicPublicationRoutes(publicApi, options.pool, {
      store: storage.store,
      bucket: publication.bucket,
    });
  }
  inputRoutes(publicApi, withTenant, storage.store, storage.bucket);
  resultRoutes(publicApi, withTenant, storage.store, storage.bucket);
  if (options.browserReport) {
    browserReportRoutes(publicApi, {
      ...options.browserReport,
      pool: options.pool,
      store: storage.store,
      bucket: storage.bucket,
      reportActor: (request, actor) => {
        routes.principals.set(request, {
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
    storage.store,
    storage.bucket,
    options.browserReport,
    options.reviewModels,
  );
  executionRoutes(publicApi, {
    withTenant,
    store: storage.store,
    bucket: storage.bucket,
    traceparent,
    options: {
      localPlanSecrets: options.localPlanSecrets === true,
      ...(options.executionModels ? { executionModels: options.executionModels } : {}),
      ...(options.reviewModels ? { reviewModels: options.reviewModels } : {}),
    },
  });
  savedActionRoutes(publicApi, withTenant, storage.store, storage.bucket, traceparent);
};

export const buildServers = async (options: ServerOptions) => {
  const cliVersionGate = minimumCliVersionGate(options.minimumCliVersion);
  await checkRuntimeRole(options.pool);
  const telemetry = options.telemetry ?? createTelemetry();
  const context: RequestContext = { spans: new WeakMap(), principals: new WeakMap() };
  const { spans, principals } = context;
  const makeServer = (listener: 'public' | 'private') => {
    const app = Fastify({
      requestTimeout: 0,
      routerOptions: { maxParamLength: 128 },
      logger: options.logger ?? false,
      logController: new LogController({ disableRequestLogging: true }),
      trustProxy: false,
    });
    app.addHook('onRoute', (route) => {
      assertRouteAccess(listener, route);
    });
    app.setErrorHandler(apiErrorHandler(context));
    observeRequests(app, telemetry, context);
    return app;
  };
  const publicApi = makeServer('public');
  const privateApi = makeServer('private');
  if (cliVersionGate) {
    publicApi.addHook('onRequest', cliVersionGate);
  }
  authenticateRequests(
    publicApi,
    { cli: options.builtInCli.verify, key: options.verifyBuiltInApiKey },
    { telemetry, context },
  );
  builtInAuthRoutes(publicApi, options.builtInAuth);
  const withTenant = tenantScope(options.pool, telemetry, context);
  identityRoute(publicApi, context, {
    pool: options.pool,
    userIdentity: options.builtInCli.userIdentity,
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
  connectionOAuthPublicRoutes(publicApi, {
    pool: options.pool,
    connections: options.connections,
    connectionRedirectUri: options.connectionRedirectUri,
    requireAdmin: options.builtInCli.requireAdmin,
  });
  evaluationRoutes(publicApi, withTenant);
  modelUsageRoutes(publicApi, withTenant);
  attemptHistoryRoutes(publicApi, withTenant);
  storageRoutes(publicApi, options, {
    withTenant,
    traceparent: (request) => telemetry.traceparent(spans.get(request)?.span),
    principals,
  });
  internalRoutes(privateApi, options.pool, telemetry);
  return { publicApi, privateApi, telemetry };
};
