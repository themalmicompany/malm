import type { Readable } from 'node:stream';
import { ZodError, type z } from 'zod';
import type { modelOperationSchema, modelProviderConfigSchema } from '@malm/eval-contracts';
import {
  anthropicRequestSchema,
  authorizedModelScopeSchema as modelScopeSchema,
} from './gateway.schema.ts';
import { ModelError, readModelBody, modelFailure } from './limits.ts';
import { signModelGrant, verifyModelGrant, modelGrantLifetimeSeconds } from './grant.ts';
import { resolveControllerModelNonce } from './controller.ts';
import { forwardProvider } from './provider.ts';
import { prepareModelBody } from './protocols/prepare.ts';
import { chatRequestSchema, responsesRequestSchema } from './protocols/requests.schema.ts';
import { observeUsage } from './usage.ts';
import { beginModelCall } from './metering.ts';
import { withModelAttempt } from './ownership.ts';
import { settleFailedCall, type GatewayContext } from './gateway-context.ts';

type ModelScope = z.infer<typeof modelScopeSchema>;
type Claims = ReturnType<typeof verifyModelGrant>;

/** The operator route that serves this scope's provider, operation and model. */
export const providerRoute = (
  { config }: GatewayContext,
  scope: ModelScope,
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

/** The pool that owns a scope's attempt: the controller pool for a runtime scope, else the main pool. */
const attemptPool = (context: GatewayContext, scope: object) => {
  const database = 'runtime' in scope ? context.controllerPool : context.pool;
  if (!database) {
    throw new ModelError('MODEL_UNAVAILABLE');
  }
  return database;
};

/** Sign a short-lived grant for a live attempt that an operator route serves. */
export const issueGrant = async (context: GatewayContext, value: ModelScope) => {
  const checked = modelScopeSchema.safeParse(value);
  if (!checked.success) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  const input = checked.data;
  providerRoute(context, input);
  const owner = await withModelAttempt(attemptPool(context, input), input, (_client, row) =>
    Promise.resolve({ org_id: row.org_id, action_revision: row.action_revision }),
  );
  const now = Math.floor(Date.now() / 1000);
  return {
    grant: signModelGrant(
      {
        ...input,
        ...owner,
        issuer: 'malm-model',
        audience: 'malm-worker-model',
        iat: now,
        exp: now + modelGrantLifetimeSeconds,
      },
      context.config.signingKey,
    ),
    expires_at: new Date((now + modelGrantLifetimeSeconds) * 1000).toISOString(),
  };
};

/** A controller nonce becomes a fresh grant; plan scopes never use this route. */
const grantForNonce = async (
  context: GatewayContext,
  nonce: string,
  operation: z.infer<typeof modelOperationSchema>,
) => {
  if (!context.controllerPool) {
    throw new ModelError('MODEL_UNAVAILABLE');
  }
  const scope = await resolveControllerModelNonce(context.controllerPool, nonce);
  if (scope.operation !== operation || scope.plan_auth === true) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  return (await issueGrant(context, scope)).grant;
};

/** The verified claims of a grant: a runtime grant only on the nonce route, and never a plan scope. */
const verifiedClaims = (context: GatewayContext, grant: string, nonceRoute: boolean) => {
  const claims = verifyModelGrant(grant, context.config.signingKey);
  if ('runtime' in claims !== nonceRoute) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  if ('runtime' in claims && claims.plan_auth === true) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  return claims;
};

const requestShape = (operation: Claims['operation']) =>
  operation === 'responses'
    ? responsesRequestSchema.shape
    : operation === 'messages'
      ? anthropicRequestSchema.shape
      : chatRequestSchema.shape;

const rejectionReason = (error: unknown) =>
  error instanceof ZodError
    ? 'schema'
    : error instanceof SyntaxError
      ? 'invalid_json'
      : 'scope_or_options';

/** Log why a body was refused: issue codes and known field names only, never values. */
const logRejectedBody = (operation: Claims['operation'], error: unknown) => {
  const shape = requestShape(operation);
  console.warn(
    JSON.stringify({
      event: 'model_body_rejected',
      operation,
      reason: rejectionReason(error),
      issues:
        error instanceof ZodError
          ? error.issues.slice(0, 8).map(({ code, path: [field] }) => ({
              code,
              field: typeof field === 'string' && Object.hasOwn(shape, field) ? field : null,
            }))
          : [],
    }),
  );
};

const preparedBody = (raw: Parameters<typeof prepareModelBody>[0], claims: Claims) => {
  try {
    return prepareModelBody(raw, claims);
  } catch (error) {
    logRejectedBody(claims.operation, error);
    throw new ModelError('MODEL_BODY_INVALID');
  }
};

/** Each call rechecks that the attempt is still live and owned by this grant. */
const assertGrantOwnsAttempt = (context: GatewayContext, claims: Claims) =>
  withModelAttempt(attemptPool(context, claims), claims, (_client, row) => {
    if (row.org_id !== claims.org_id || row.action_revision !== claims.action_revision) {
      throw new ModelError('MODEL_SCOPE_INVALID');
    }
    return Promise.resolve();
  });

const grantFailure = (error: unknown, signal: AbortSignal) =>
  error instanceof ModelError
    ? error
    : error instanceof SyntaxError
      ? new ModelError('MODEL_BODY_INVALID')
      : modelFailure(signal);

/** Forward one grant-authorized call to its operator route, metering its usage. */
export const forwardGrant = async (
  context: GatewayContext,
  source: Readable,
  call: {
    grant: string;
    signal?: AbortSignal | undefined;
    /** Set on the controller nonce route: the grant is a nonce for this operation. */
    operation?: z.infer<typeof modelOperationSchema> | undefined;
    anthropic?: { version: string; beta?: string } | undefined;
  },
) => {
  const { config } = context;
  const observation = context.observations?.start('model.forward');
  const signal = call.signal ?? AbortSignal.any([]);
  let finishCall: Awaited<ReturnType<typeof beginModelCall>> | undefined;
  try {
    const grant = call.operation
      ? await grantForNonce(context, call.grant, call.operation)
      : call.grant;
    const claims = verifiedClaims(context, grant, Boolean(call.operation));
    const route = providerRoute(context, claims);
    const prepared = preparedBody(await readModelBody(source, signal), claims);
    verifyModelGrant(grant, config.signingKey);
    await assertGrantOwnsAttempt(context, claims);
    if (signal.aborted) {
      throw modelFailure(signal);
    }
    verifyModelGrant(grant, config.signingKey);
    const usage = observeUsage(claims.operation, prepared.stream);
    finishCall = await beginModelCall(context.pool, claims);
    signal.throwIfAborted();
    verifyModelGrant(grant, config.signingKey);
    const finish = finishCall;
    const response = await forwardProvider(route, {
      ...prepared,
      ...call.anthropic,
      signal,
      accounting: { chunk: usage.chunk, finish: (complete) => finish(usage.finish(complete)) },
    });
    observation?.watch(response.body);
    return response;
  } catch (error) {
    throw await settleFailedCall({ finishCall, source, observation }, () =>
      grantFailure(error, signal),
    );
  }
};
