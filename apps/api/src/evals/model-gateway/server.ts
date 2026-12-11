import Fastify, { LogController } from 'fastify';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { Readable } from 'node:stream';
import { sql } from 'drizzle-orm';
import { ZodError } from 'zod';
import { assertRestrictedRole, type Database } from '../../database/connection.ts';
import { ApiError, apiErrorResponse } from '@malm/contracts';
import { httpStatusSchema } from '../../request-handling/request.schema.ts';
import { ModelError } from './gateway.ts';
import type { createModelGateway } from './gateway.ts';
import { header, planCaller, planCredential } from './plan-route.ts';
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

/** HTTP status for a gateway failure: stable codes keep theirs, anything unknown is a transient 503. */
const failureStatus = (error: unknown) => {
  const parsedStatus = httpStatusSchema.safeParse(error);
  const nativeStatus = parsedStatus.success ? parsedStatus.data.statusCode : 0;
  return error instanceof ApiError
    ? error.status
    : error instanceof ModelError
      ? (modelErrorStatus[error.code] ?? 503)
      : error instanceof ZodError
        ? 400
        : [400, 413, 415, 429].includes(nativeStatus)
          ? nativeStatus
          : 503;
};

/** The stable code for a gateway failure with this status. */
const failureCode = (error: unknown, status: number) =>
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

/** Who a call is: a plan call when it carries `x-malm-model-grant`, else a grant-bearing call. */
const callerGrant = (
  request: FastifyRequest,
  gate: { operation: z.infer<typeof modelOperationSchema>; localPlanSecrets: boolean },
): { plan: ReturnType<typeof planCaller> } | { grant: string } => {
  const planGrant = header(request.headers['x-malm-model-grant']);
  return planGrant !== undefined
    ? { plan: planCaller(request, planGrant, gate) }
    : {
        grant: ordinaryGrant(request.headers.authorization, header(request.headers['x-api-key'])),
      };
};

/** The grant an ordinary call presents as its bearer, refused when another scheme is used. */
const bearerGrant = (authorization: string | undefined) => {
  if (authorization && !authorization.startsWith('Bearer ')) {
    throw new ApiError(401, 'MODEL_GRANT_INVALID', 'A limited model grant is required.');
  }
  return authorization?.slice(7);
};

/** An ordinary call's grant: the bearer or x-api-key, and both must agree when both are sent. */
const ordinaryGrant = (authorization: string | undefined, apiKey: string | undefined) => {
  const bearer = bearerGrant(authorization);
  const grant = bearer ?? apiKey;
  if (grant === undefined || (apiKey && bearer && apiKey !== bearer)) {
    throw new ApiError(401, 'MODEL_GRANT_INVALID', 'A limited model grant is required.');
  }
  return grant;
};

/** Abort the upstream call when the caller goes away before the reply finished. */
const callerAbort = (request: FastifyRequest, reply: FastifyReply) => {
  const controller = new AbortController();
  request.raw.once('aborted', () => {
    controller.abort();
  });
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) {
      controller.abort();
    }
  });
  return controller.signal;
};

const anthropicHeaders = (request: FastifyRequest) => {
  const beta = header(request.headers['anthropic-beta']);
  const version = header(request.headers['anthropic-version']) ?? '2023-06-01';
  return beta ? { version, beta } : { version };
};

type GatewayServerOptions = {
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
};

/** One model operation's route handler: authenticate the caller, then stream the upstream reply. */
const modelRoute =
  (options: GatewayServerOptions, operation: z.infer<typeof modelOperationSchema>) =>
  async (request: FastifyRequest, reply: FastifyReply) => {
    const caller = callerGrant(request, {
      operation,
      localPlanSecrets: options.localPlanSecrets === true,
    });
    if (!(request.body instanceof Readable)) {
      throw new ApiError(401, 'MODEL_GRANT_INVALID', 'A limited model grant is required.');
    }
    const signal = callerAbort(request, reply);
    const payload = Readable.from(request.body.iterator({ destroyOnReturn: false }), {
      objectMode: false,
    });
    try {
      const anthropic = anthropicHeaders(request);
      const response =
        'plan' in caller
          ? await options.gateway.forwardPlan(caller.plan.nonce, payload, {
              credential: planCredential(operation, { ...caller.plan, anthropic }),
              signal,
            })
          : await options.gateway.forward(caller.grant, payload, { signal, operation, anthropic });
      return await reply.code(response.status).type(response.contentType).send(response.body);
    } catch (error) {
      // Closing a caller-owned request stream before replying loses the HTTP error.
      reply.header('Connection', 'close');
      throw error;
    }
  };

export const buildModelGatewayServer = async (options: GatewayServerOptions) => {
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
    const status = failureStatus(error);
    const code = failureCode(error, status);
    request.log.info({
      event: 'model_gateway_request_rejected',
      code,
      request_id: request.id,
      ...observations.context(request),
      status,
    });
    const body = apiErrorResponse(error instanceof Error ? error : new Error(), {
      status,
      code,
      requestId: request.id,
      safeRead: ['GET', 'HEAD'].includes(request.method),
    });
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
    for (const operation of ['messages', 'responses', 'chat-completions'] as const) {
      model.post(modelOperationPath(operation), modelRoute(options, operation));
    }
    done();
  });
  return api;
};
