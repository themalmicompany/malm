import type { Readable } from 'node:stream';
import { ZodError } from 'zod';
import { parseJson } from '@malm/contracts';
import { anthropicRequestSchema } from './gateway.schema.ts';
import { ModelError, readModelBody, modelFailure } from './limits.ts';
import { resolveControllerModelNonce, withControllerModelAttempt } from './controller.ts';
import { forwardPlanProvider } from './provider.ts';
import { responsesRequestSchema } from './protocols/requests.schema.ts';
import { observeUsage } from './usage.ts';
import { beginModelCall } from './metering.ts';
import { settleFailedCall, type GatewayContext } from './gateway-context.ts';

/** The caller's own plan credential, forwarded unchanged to its plan's fixed host. */
export type PlanCredential =
  | { operation: 'messages'; authorization: string; version: string; beta?: string }
  | { operation: 'responses'; authorization: string; accountId: string };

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

const planFailure = (error: unknown, signal: AbortSignal) =>
  error instanceof ModelError
    ? error
    : error instanceof ZodError || error instanceof SyntaxError
      ? new ModelError('MODEL_BODY_INVALID')
      : modelFailure(signal);

/** The plan grant's scope and route, once its attempt is checked live. */
const livePlanScope = async (
  { controllerPool }: GatewayContext,
  call: { nonce: string; credential: PlanCredential },
) => {
  if (!controllerPool) {
    throw new ModelError('MODEL_UNAVAILABLE');
  }
  const scope = await resolveControllerModelNonce(controllerPool, call.nonce);
  const route = planRoute(scope, call.credential);
  // The normal route's attempt/liveness checks: an org, execution or attempt
  // that stopped authorizes no plan forwarding, and the trial's model route
  // must match the grant.
  await withControllerModelAttempt(controllerPool, scope, async () => {});
  return { scope, route };
};

/** The plan body, parsed for its operation; its model must be the grant's model. */
const planRequest = (credential: PlanCredential, text: string, model: string) => {
  const request = (
    credential.operation === 'messages' ? anthropicRequestSchema : responsesRequestSchema
  ).parse(parseJson(text));
  if (request.model !== model) {
    throw new ModelError('MODEL_BODY_INVALID');
  }
  return request;
};

/**
 * Plan passthrough: the caller's own credential goes to its plan's fixed host
 * (Claude plan messages, ChatGPT plan Codex responses), and the trial's opaque
 * grant only proves the execution/trial binding. The operator key is never
 * used; usage is recorded where the response allows it.
 */
export const forwardPlanCall = async (
  context: GatewayContext,
  source: Readable,
  call: { nonce: string; credential: PlanCredential; signal?: AbortSignal | undefined },
) => {
  const { credential } = call;
  const observation = context.observations?.start('model.forward');
  const signal = call.signal ?? AbortSignal.any([]);
  let finishCall: Awaited<ReturnType<typeof beginModelCall>> | undefined;
  try {
    const { scope, route } = await livePlanScope(context, call);
    const text = (await readModelBody(source, signal)).toString('utf8');
    const request = planRequest(credential, text, scope.model);
    if (signal.aborted) {
      throw modelFailure(signal);
    }
    const usage = observeUsage(scope.operation, request.stream);
    finishCall = await beginModelCall(context.pool, scope);
    const finish = finishCall;
    const response = await forwardPlanProvider(route, {
      credential: planHeaders(credential),
      body: text,
      stream: request.stream,
      signal,
      accounting: { chunk: usage.chunk, finish: (complete) => finish(usage.finish(complete)) },
    });
    observation?.watch(response.body);
    return response;
  } catch (error) {
    throw await settleFailedCall({ finishCall, source, observation }, () =>
      planFailure(error, signal),
    );
  }
};
