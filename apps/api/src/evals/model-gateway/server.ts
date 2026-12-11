import Fastify, { LogController } from 'fastify';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { Readable } from 'node:stream';
import { sql } from 'drizzle-orm';
import { ZodError } from 'zod';
import { assertRestrictedRole, type Database } from '../../database/connection.ts';
import { ApiError, apiErrorResponse } from '@malm/contracts';
import type { ApiErrorCode } from '@malm/contracts';
import { httpStatusSchema } from '../../request-handling/request.schema.ts';
import { ModelError } from './gateway.ts';
import type { createModelGateway, PlanCredential } from './gateway.ts';
import { modelOperationPath } from '@malm/eval-contracts';
import type { modelOperationSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { observeModelGatewayRequests } from './observability/request.ts';

/** HTTP status per model error code; any other code is a transient 503. */
const modelErrorStatus: Partial<Record<ModelError['code'], number>> = {
  MODEL_GRANT_INVALID: 401,
  MODEL_SCOPE_INVALID: 403,
  MODEL_BODY_INVALID: 400,
  PLAN_AUTH_REJECTED: 401,
  MODEL_PROVIDER_AUTH_REJECTED: 401,
  MODEL_PROVIDER_PERMISSION_DENIED: 403,
  MODEL_PROVIDER_CREDIT_EXHAUSTED: 402,
  MODEL_BUSY: 429,
  PLAN_RATE_LIMITED: 429,
};

/**
 * The plan route gate. A request with an `x-malm-model-grant` header is a plan
 * passthrough; it is refused with a stable code unless local plan Secrets are
 * on and it presents the agent's own bearer: Claude Code's on messages, Codex's
 * with its ChatGPT account on responses. A request without the header is the
 * ordinary grant route and returns `undefined`.
 */
export const planRouteRefusal = (
  localPlanSecrets: boolean,
  operation: string | undefined,
  call: {
    grant: string | undefined;
    authorization: string | undefined;
    accountId?: string | undefined;
  },
): { status: number; code: ApiErrorCode; message: string } | undefined => {
  if (call.grant === undefined) {
    return undefined;
  }
  if (!localPlanSecrets) {
    return {
      status: 400,
      code: 'TRIAL_PLAN_UNSUPPORTED',
      message: 'Plan forwarding is disabled; start the local server with malm server up.',
    };
  }
  if (operation !== 'messages' && operation !== 'responses') {
    return {
      status: 400,
      code: 'TRIAL_PLAN_UNSUPPORTED',
      message: 'Plan forwarding supports only the messages and responses operations.',
    };
  }
  return planCredentialRefusal(operation, call);
};

const planCredentialRefusal = (
  operation: 'messages' | 'responses',
  {
    authorization,
    accountId,
  }: { authorization: string | undefined; accountId?: string | undefined },
) => {
  if (!authorization?.startsWith('Bearer ') || authorization.length <= 'Bearer '.length) {
    return {
      status: 401,
      code: 'MODEL_GRANT_INVALID',
      message: 'A plan bearer credential is required.',
    } as const;
  }
  if (operation === 'responses' && !accountId) {
    return {
      status: 401,
      code: 'MODEL_GRANT_INVALID',
      message: 'A ChatGPT plan call requires its ChatGPT account header.',
    } as const;
  }
  return undefined;
};

/** The upstream credential a plan call forwards: the agent's bearer plus its plan's own headers. */
const planCredential = (
  operation: string,
  call: {
    authorization: string;
    accountId: string | undefined;
    anthropic: { version: string; beta?: string };
  },
): PlanCredential =>
  operation === 'responses'
    ? { operation, authorization: call.authorization, accountId: call.accountId ?? '' }
    : { operation: 'messages', authorization: call.authorization, ...call.anthropic };

export const buildModelGatewayServer = async (options: {
  gateway: ReturnType<typeof createModelGateway>;
  tls: { key: Buffer; cert: Buffer };
  /** The main service pool; readiness always proves it answers. */
  pool?: Database;
  /** The model role's pool; readiness verifies its restricted role when set. */
  modelPool?: Database;
  /** Accept the plan passthrough route; set only by `malm server up`. */
  localPlanSecrets?: boolean;
  logger?: boolean;
  telemetry?: Parameters<typeof observeModelGatewayRequests>[1];
}) => {
  const api = Fastify({
    https: { ...options.tls, minVersion: 'TLSv1.2' },
    bodyLimit: Number.MAX_SAFE_INTEGER,
    requestTimeout: 0,
    logger: options.logger ?? false,
    logController: new LogController({ disableRequestLogging: true }),
    routerOptions: { maxParamLength: 128 },
  });
  const observations = observeModelGatewayRequests(api, options.telemetry);
  api.setErrorHandler((error, request, reply) => {
    const parsedStatus = httpStatusSchema.safeParse(error);
    const nativeStatus = parsedStatus.success ? parsedStatus.data.statusCode : 0;
    const status =
      error instanceof ApiError
        ? error.status
        : error instanceof ModelError
          ? (modelErrorStatus[error.code] ?? 503)
          : error instanceof ZodError
            ? 400
            : [400, 413, 415, 429].includes(nativeStatus)
              ? nativeStatus
              : 503;
    const code =
      error instanceof ApiError || error instanceof ModelError
        ? error.code
        : status === 400
          ? 'INVALID_REQUEST'
          : status === 413
            ? 'PAYLOAD_TOO_LARGE'
            : status === 415
              ? 'UNSUPPORTED_MEDIA_TYPE'
              : status === 429
                ? 'RATE_LIMITED'
                : 'SERVICE_UNAVAILABLE';
    request.log.info({
      event: 'model_gateway_request_rejected',
      code,
      request_id: request.id,
      ...observations.context(request),
      status,
    });
    const body = apiErrorResponse(
      error instanceof Error ? error : new Error(),
      status,
      code,
      request.id,
      ['GET', 'HEAD'].includes(request.method),
    );
    if (error instanceof ModelError && error.provider) {
      // Already sanitized where the provider response was classified.
      body.error.message = error.provider.message;
      body.error.details = { provider_status: error.provider.status };
    }
    reply.code(status).send(body);
  });
  api.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!request.routeOptions.url) {
      throw new ApiError(404, 'NOT_FOUND', 'Resource not found.');
    }
  });
  api.get('/health/ready', async () => {
    const role = options.modelPool
      ? assertRestrictedRole(options.modelPool, 'malm_gateway')
      : undefined;
    const main = options.pool ? options.pool.execute(sql`SELECT 1`) : undefined;
    await Promise.all([role, main]);
    return { status: 'ready' };
  });
  await api.register((model, _options, done) => {
    model.removeContentTypeParser('application/json');
    model.addContentTypeParser('application/json', (_request, payload, done) => {
      done(null, payload);
    });
    const header = (value: string | string[] | undefined): string | undefined =>
      typeof value === 'string' ? value : undefined;
    const forward =
      (operation: z.infer<typeof modelOperationSchema>) =>
      async (request: FastifyRequest, reply: FastifyReply) => {
        const planGrant = header(request.headers['x-malm-model-grant']);
        const authorization = request.headers.authorization;
        const accountId = header(request.headers['chatgpt-account-id']);
        let callerAuthorization: string | undefined;
        let grant: string | undefined;
        if (planGrant !== undefined) {
          // A plan call carries the agent's own bearer and the grant separately;
          // it never uses x-api-key or the operator key.
          const call = { grant: planGrant, authorization, accountId };
          const refusal = planRouteRefusal(options.localPlanSecrets === true, operation, call);
          if (refusal) {
            throw new ApiError(refusal.status, refusal.code, refusal.message);
          }
          // Forward the caller's header value unchanged; the slice above is
          // only the presence check.
          callerAuthorization = authorization;
        } else {
          if (authorization && !authorization.startsWith('Bearer ')) {
            throw new ApiError(401, 'MODEL_GRANT_INVALID', 'A limited model grant is required.');
          }
          const bearer = authorization?.slice(7);
          const apiKey = header(request.headers['x-api-key']);
          grant = bearer ?? apiKey;
          if (typeof grant !== 'string' || (apiKey && bearer && apiKey !== bearer)) {
            throw new ApiError(401, 'MODEL_GRANT_INVALID', 'A limited model grant is required.');
          }
        }
        if (!(request.body instanceof Readable)) {
          throw new ApiError(401, 'MODEL_GRANT_INVALID', 'A limited model grant is required.');
        }
        const controller = new AbortController();
        const { signal } = controller;
        request.raw.once('aborted', () => {
          controller.abort();
        });
        reply.raw.once('close', () => {
          if (!reply.raw.writableFinished) {
            controller.abort();
          }
        });
        const payload = Readable.from(request.body.iterator({ destroyOnReturn: false }), {
          objectMode: false,
        });
        try {
          const beta = header(request.headers['anthropic-beta']);
          const version = header(request.headers['anthropic-version']) ?? '2023-06-01';
          const anthropic = beta ? { version, beta } : { version };
          const response =
            planGrant !== undefined && callerAuthorization !== undefined
              ? await options.gateway.forwardPlan(
                  planGrant,
                  planCredential(operation, {
                    authorization: callerAuthorization,
                    accountId,
                    anthropic,
                  }),
                  payload,
                  controller.signal,
                )
              : await options.gateway.forward(grant ?? '', payload, signal, operation, anthropic);
          return await reply.code(response.status).type(response.contentType).send(response.body);
        } catch (error) {
          // Closing a caller-owned request stream before replying loses the HTTP error.
          reply.header('Connection', 'close');
          throw error;
        }
      };
    for (const operation of ['messages', 'responses', 'chat-completions'] as const) {
      model.post(modelOperationPath(operation), (request, reply) =>
        forward(operation)(request, reply),
      );
    }
    done();
  });
  return api;
};
