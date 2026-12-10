import type { Database } from '../../database/connection.ts';
import type { Redis } from 'ioredis';
import type { Readable } from 'node:stream';
import { ZodError, type z } from 'zod';
import type { modelGrantSchema } from './gateway.schema.ts';
import { modelConfigSchema } from '@malm/eval-contracts';
import type { modelOperationSchema, modelProviderConfigSchema } from '@malm/eval-contracts';
import {
  anthropicRequestSchema,
  authorizedModelScopeSchema as modelScopeSchema,
  modelRedisOptionsSchema,
} from './gateway.schema.ts';
import { ModelError, readModelBody, modelFailure } from './limits.ts';
import { signModelGrant, verifyModelGrant, modelGrantLifetimeSeconds } from './grant.ts';
import {
  allocateModelBudget,
  reserveModelCall,
  dispatchControllerModelCall,
  settleControllerModelCall,
} from './budget.ts';
import { resolveControllerModelNonce, withControllerModelAttempt } from './controller.ts';
import { forwardPlanProvider, forwardProvider } from './provider.ts';
import { prepareModelBody } from './protocols/prepare.ts';
import { chatRequestSchema, responsesRequestSchema } from './protocols/requests.schema.ts';
import { validateModelDestinations } from './protocols/destinations.ts';
import { requireModelRedis } from './redis.ts';
import type { OperationTelemetry } from '@malm/contracts';
import { canonicalJson, parseJson } from '@malm/contracts';
import { observeUsage } from './usage.ts';
import { beginModelCall } from './metering.ts';
export { ModelError } from './limits.ts';
export const createModelGateway = (
  pool: Database,
  redis: Redis,
  input: z.input<typeof modelConfigSchema>,
  observations?: OperationTelemetry,
  controllerPool?: Database,
) => {
  const config = modelConfigSchema.parse(input);
  modelRedisOptionsSchema.parse(redis.options);
  validateModelDestinations(config);
  const connection = (
    scope: z.infer<typeof modelScopeSchema>,
  ): z.infer<typeof modelProviderConfigSchema> => {
    const route = config.providers.find(
      (route) =>
        route.provider === scope.provider &&
        route.operation === scope.operation &&
        route.allowedModels.includes(scope.model),
    );
    if (!route) {
      throw new ModelError('MODEL_SCOPE_INVALID');
    }
    return route;
  };
  const issue = async (value: z.infer<typeof modelScopeSchema>, expectedRedisEpoch?: string) => {
    const checked = modelScopeSchema.safeParse(value);
    if (!checked.success) {
      throw new ModelError('MODEL_SCOPE_INVALID');
    }
    const input = checked.data;
    connection(input);
    if ('runtime' in input && !expectedRedisEpoch) {
      throw new ModelError('MODEL_BUDGET_UNAVAILABLE');
    }
    const database = 'runtime' in input ? controllerPool : pool;
    if (!database) {
      throw new ModelError('MODEL_UNAVAILABLE');
    }
    const allocation = await allocateModelBudget(database, redis, input, expectedRedisEpoch);
    const now = Math.floor(Date.now() / 1000);
    return {
      grant: signModelGrant(
        {
          ...input,
          ...allocation,
          issuer: 'malm-model',
          audience: 'malm-worker-model',
          iat: now,
          exp: now + modelGrantLifetimeSeconds,
        },
        config.signingKey,
      ),
      expires_at: new Date((now + modelGrantLifetimeSeconds) * 1000).toISOString(),
      allocation_id: allocation.allocation_id,
      usage_basis: 'conservative_reserved_tokens',
    };
  };
  const forward = async (
    grant: string,
    source: Readable,
    caller?: AbortSignal,
    operation?: z.infer<typeof modelOperationSchema>,
    anthropic: { version?: string; beta?: string } = {},
  ) => {
    const observation = observations?.start('model.forward');
    const signal = caller ?? AbortSignal.any([]);
    let reservation:
      { claims: z.infer<typeof modelGrantSchema>; id: string; pool: Database } | undefined;
    let settlement: Promise<void> | undefined;
    const settle = (complete: boolean) => {
      const current = reservation;
      if (!current) {
        return Promise.resolve();
      }
      settlement ??= settleControllerModelCall(
        current.pool,
        redis,
        current.claims,
        current.id,
        complete,
      );
      return settlement;
    };
    let finishCall: Awaited<ReturnType<typeof beginModelCall>> | undefined;
    try {
      if (operation) {
        if (!controllerPool) {
          throw new ModelError('MODEL_UNAVAILABLE');
        }
        const { scope, redis_run_id } = await resolveControllerModelNonce(
          controllerPool,
          redis,
          grant,
        );
        if (scope.operation !== operation || scope.plan_auth === true) {
          throw new ModelError('MODEL_SCOPE_INVALID');
        }
        grant = (await issue(scope, redis_run_id)).grant;
      }
      const claims = verifyModelGrant(grant, config.signingKey);
      if ('runtime' in claims !== Boolean(operation)) {
        throw new ModelError('MODEL_SCOPE_INVALID');
      }
      if ('runtime' in claims && claims.plan_auth === true) {
        throw new ModelError('MODEL_SCOPE_INVALID');
      }
      const route = connection(claims);
      const raw = await readModelBody(source, signal);
      let prepared;
      try {
        prepared = prepareModelBody(raw, claims);
      } catch (error) {
        const shape =
          claims.operation === 'responses'
            ? responsesRequestSchema.shape
            : claims.operation === 'messages'
              ? anthropicRequestSchema.shape
              : chatRequestSchema.shape;
        console.warn(
          JSON.stringify({
            event: 'model_body_rejected',
            operation: claims.operation,
            reason:
              error instanceof ZodError
                ? 'schema'
                : error instanceof SyntaxError
                  ? 'invalid_json'
                  : 'scope_or_options',
            issues:
              error instanceof ZodError
                ? error.issues.slice(0, 8).map(({ code, path: [field] }) => ({
                    code,
                    field: typeof field === 'string' && Object.hasOwn(shape, field) ? field : null,
                  }))
                : [],
          }),
        );
        throw new ModelError('MODEL_BODY_INVALID');
      }
      const { body } = prepared;
      verifyModelGrant(grant, config.signingKey);
      const selectedPool = 'runtime' in claims ? controllerPool : pool;
      if (!selectedPool) {
        throw new ModelError('MODEL_UNAVAILABLE');
      }
      const requestId = await reserveModelCall(
        selectedPool,
        redis,
        claims,
        'runtime' in claims ? canonicalJson(parseJson(body)).hash : undefined,
      );
      if (requestId) {
        reservation = { claims, id: requestId, pool: selectedPool };
      }
      if (signal.aborted) {
        throw modelFailure(signal);
      }
      await requireModelRedis(redis, claims.redis_run_id);
      verifyModelGrant(grant, config.signingKey);
      const usage = observeUsage(claims.operation, prepared.stream);
      finishCall = await beginModelCall(pool, claims);
      signal.throwIfAborted();
      verifyModelGrant(grant, config.signingKey);
      const finish = finishCall;
      if (reservation) {
        await dispatchControllerModelCall(selectedPool, redis, claims, reservation.id);
      }
      const response = await forwardProvider(
        route,
        body,
        { stream: prepared.stream, ...anthropic },
        signal,
        {
          chunk: usage.chunk,
          finish: (complete) => finish(usage.finish(complete)),
        },
      );
      observation?.watch(response.body);
      return {
        ...response,
        reserved: { calls: 0, tokens: 0 },
        usage_basis: 'conservative_reserved_tokens',
        ...(reservation
          ? { settle: (complete: boolean) => settle(complete || usage.responseCompleted()) }
          : {}),
      };
    } catch (error) {
      // A definitive provider refusal did no work: close the dispatched request
      // instead of marking it uncertain, which would block every retry.
      const definitive = error instanceof ModelError && error.provider !== undefined;
      await settle(definitive)
        .catch(() => {
          // Redis failed: never leave the request dispatched, mark it uncertain instead.
          settlement = undefined;
          return settle(false);
        })
        .catch(() => {});
      if (finishCall) {
        await finishCall({ usage: null, model: null, tier: null }).catch(() => {
          console.error(JSON.stringify({ event: 'model_usage_capture_failed' }));
        });
      }
      source.destroy();
      const failure =
        error instanceof ModelError
          ? error
          : error instanceof SyntaxError
            ? new ModelError('MODEL_BODY_INVALID')
            : modelFailure(signal);
      observation?.finish(failure);
      throw failure;
    }
  };
  /**
   * Claude plan passthrough: the caller's own bearer token goes to the fixed
   * Anthropic messages host, and the trial's opaque grant only proves the
   * execution/trial binding. The operator key is never used and budget never
   * blocks the call; usage is recorded where the response allows it.
   */
  const forwardPlan = async (
    nonce: string,
    authorization: string,
    anthropic: { version: string; beta?: string },
    source: Readable,
    caller?: AbortSignal,
  ) => {
    const observation = observations?.start('model.forward');
    const signal = caller ?? AbortSignal.any([]);
    let finishCall: Awaited<ReturnType<typeof beginModelCall>> | undefined;
    try {
      if (!controllerPool) {
        throw new ModelError('MODEL_UNAVAILABLE');
      }
      const { scope, redis_run_id } = await resolveControllerModelNonce(
        controllerPool,
        redis,
        nonce,
      );
      if (
        scope.plan_auth !== true ||
        scope.provider !== 'anthropic' ||
        scope.operation !== 'messages'
      ) {
        throw new ModelError('MODEL_SCOPE_INVALID');
      }
      // The same Redis boot check as a signed grant; no budget allocation.
      await requireModelRedis(redis, redis_run_id);
      // The normal route's attempt/liveness checks, without a budget
      // reservation: an org, execution or attempt that stopped authorizes no
      // plan forwarding, and the trial's model route must match the grant.
      await withControllerModelAttempt(controllerPool, scope, async () => {});
      const raw = await readModelBody(source, signal);
      const text = raw.toString('utf8');
      const request = anthropicRequestSchema.parse(parseJson(text));
      if (request.model !== scope.model) {
        throw new ModelError('MODEL_BODY_INVALID');
      }
      if (signal.aborted) {
        throw modelFailure(signal);
      }
      const usage = observeUsage('messages', request.stream);
      finishCall = await beginModelCall(pool, scope);
      const finish = finishCall;
      const response = await forwardPlanProvider(
        authorization,
        text,
        {
          stream: request.stream,
          version: anthropic.version,
          ...(anthropic.beta ? { beta: anthropic.beta } : {}),
        },
        signal,
        {
          chunk: usage.chunk,
          finish: (complete) => finish(usage.finish(complete)),
        },
      );
      observation?.watch(response.body);
      return {
        ...response,
        reserved: { calls: 0, tokens: 0 },
        usage_basis: 'observed_usage',
        // No budget reservation exists to settle; usage settles through the stream.
        settle: undefined,
      };
    } catch (error) {
      if (finishCall) {
        await finishCall({ usage: null, model: null, tier: null }).catch(() => {
          console.error(JSON.stringify({ event: 'model_usage_capture_failed' }));
        });
      }
      source.destroy();
      const failure =
        error instanceof ModelError
          ? error
          : error instanceof ZodError || error instanceof SyntaxError
            ? new ModelError('MODEL_BODY_INVALID')
            : modelFailure(signal);
      observation?.finish(failure);
      throw failure;
    }
  };
  return {
    issue: (...args: Parameters<typeof issue>) =>
      observations ? observations.run('model.issue', () => issue(...args)) : issue(...args),
    forward,
    forwardPlan,
    models: Object.freeze(config.providers.flatMap((provider) => provider.allowedModels)),
  };
};
