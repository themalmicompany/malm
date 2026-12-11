import type { Database } from '../../database/connection.ts';
import type { Readable } from 'node:stream';
import { ZodError, type z } from 'zod';
import { modelConfigSchema } from '@malm/eval-contracts';
import type { modelOperationSchema, modelProviderConfigSchema } from '@malm/eval-contracts';
import {
  anthropicRequestSchema,
  authorizedModelScopeSchema as modelScopeSchema,
} from './gateway.schema.ts';
import { ModelError, readModelBody, modelFailure } from './limits.ts';
import { signModelGrant, verifyModelGrant, modelGrantLifetimeSeconds } from './grant.ts';
import { resolveControllerModelNonce, withControllerModelAttempt } from './controller.ts';
import { forwardPlanProvider, forwardProvider } from './provider.ts';
import { prepareModelBody } from './protocols/prepare.ts';
import { chatRequestSchema, responsesRequestSchema } from './protocols/requests.schema.ts';
import { validateModelDestinations } from './protocols/destinations.ts';
import type { OperationTelemetry } from '@malm/contracts';
import { parseJson } from '@malm/contracts';
import { observeUsage } from './usage.ts';
import { beginModelCall } from './metering.ts';
import { withModelAttempt } from './ownership.ts';

/** The caller's own plan credential, forwarded unchanged to its plan's fixed host. */
export type PlanCredential =
  | { operation: 'messages'; authorization: string; version: string; beta?: string }
  | { operation: 'responses'; authorization: string; accountId: string };
export { ModelError } from './limits.ts';

/** A plan grant reaches only its own plan's route, never another provider or operation. */
const planRoute = (
  scope: { plan_auth?: boolean | undefined; provider: string; operation: string },
  credential: PlanCredential,
): 'anthropic' | 'openai' => {
  const routes: Record<string, 'anthropic' | 'openai'> = {
    'anthropic/messages': 'anthropic',
    'openai/responses': 'openai',
  };
  const route = routes[`${scope.provider}/${scope.operation}`];
  if (scope.plan_auth !== true || route === undefined || credential.operation !== scope.operation) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  return route;
};

/** The upstream headers a plan call forwards: the agent's bearer plus its plan's own headers. */
const planHeaders = (credential: PlanCredential): Record<string, string> =>
  credential.operation === 'messages'
    ? {
        authorization: credential.authorization,
        'anthropic-version': credential.version,
        ...(credential.beta ? { 'anthropic-beta': credential.beta } : {}),
      }
    : { authorization: credential.authorization, 'chatgpt-account-id': credential.accountId };
export const createModelGateway = (
  pool: Database,
  input: z.input<typeof modelConfigSchema>,
  observations?: OperationTelemetry,
  controllerPool?: Database,
) => {
  const config = modelConfigSchema.parse(input);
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
  const issue = async (value: z.infer<typeof modelScopeSchema>) => {
    const checked = modelScopeSchema.safeParse(value);
    if (!checked.success) {
      throw new ModelError('MODEL_SCOPE_INVALID');
    }
    const input = checked.data;
    connection(input);
    const database = 'runtime' in input ? controllerPool : pool;
    if (!database) {
      throw new ModelError('MODEL_UNAVAILABLE');
    }
    const owner = await withModelAttempt(database, input, (_client, row) =>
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
        config.signingKey,
      ),
      expires_at: new Date((now + modelGrantLifetimeSeconds) * 1000).toISOString(),
    };
  };
  const forward = async (
    grant: string,
    source: Readable,
    caller?: AbortSignal,
    operation?: z.infer<typeof modelOperationSchema>,
    anthropic?: { version: string; beta?: string },
  ) => {
    const observation = observations?.start('model.forward');
    const signal = caller ?? AbortSignal.any([]);
    let finishCall: Awaited<ReturnType<typeof beginModelCall>> | undefined;
    try {
      if (operation) {
        if (!controllerPool) {
          throw new ModelError('MODEL_UNAVAILABLE');
        }
        const scope = await resolveControllerModelNonce(controllerPool, grant);
        if (scope.operation !== operation || scope.plan_auth === true) {
          throw new ModelError('MODEL_SCOPE_INVALID');
        }
        grant = (await issue(scope)).grant;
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
      // Each call rechecks that the attempt is still live and owned by this grant.
      await withModelAttempt(selectedPool, claims, (_client, row) => {
        if (row.org_id !== claims.org_id || row.action_revision !== claims.action_revision) {
          throw new ModelError('MODEL_SCOPE_INVALID');
        }
        return Promise.resolve();
      });
      if (signal.aborted) {
        throw modelFailure(signal);
      }
      verifyModelGrant(grant, config.signingKey);
      const usage = observeUsage(claims.operation, prepared.stream);
      finishCall = await beginModelCall(pool, claims);
      signal.throwIfAborted();
      verifyModelGrant(grant, config.signingKey);
      const finish = finishCall;
      const response = await forwardProvider(route, body, { ...prepared, ...anthropic }, signal, {
        chunk: usage.chunk,
        finish: (complete) => finish(usage.finish(complete)),
      });
      observation?.watch(response.body);
      return response;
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
          : error instanceof SyntaxError
            ? new ModelError('MODEL_BODY_INVALID')
            : modelFailure(signal);
      observation?.finish(failure);
      throw failure;
    }
  };
  /**
   * Plan passthrough: the caller's own credential goes to its plan's fixed host
   * (Claude plan messages, ChatGPT plan Codex responses), and the trial's opaque
   * grant only proves the execution/trial binding. The operator key is never
   * used; usage is recorded where the response allows it.
   */
  const forwardPlan = async (
    nonce: string,
    credential: PlanCredential,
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
      const scope = await resolveControllerModelNonce(controllerPool, nonce);
      const route = planRoute(scope, credential);
      // The normal route's attempt/liveness checks: an org, execution or attempt
      // that stopped authorizes no plan forwarding, and the trial's model route
      // must match the grant.
      await withControllerModelAttempt(controllerPool, scope, async () => {});
      const raw = await readModelBody(source, signal);
      const text = raw.toString('utf8');
      const request = (
        credential.operation === 'messages' ? anthropicRequestSchema : responsesRequestSchema
      ).parse(parseJson(text));
      if (request.model !== scope.model) {
        throw new ModelError('MODEL_BODY_INVALID');
      }
      if (signal.aborted) {
        throw modelFailure(signal);
      }
      const usage = observeUsage(scope.operation, request.stream);
      finishCall = await beginModelCall(pool, scope);
      const finish = finishCall;
      const response = await forwardPlanProvider(
        route,
        planHeaders(credential),
        text,
        {
          stream: request.stream,
          accounting: { chunk: usage.chunk, finish: (complete) => finish(usage.finish(complete)) },
        },
        signal,
      );
      observation?.watch(response.body);
      return response;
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
