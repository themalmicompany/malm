import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { ApiError } from '@malm/contracts';
import type { ApiErrorCode } from '@malm/contracts';
import type { modelOperationSchema } from '@malm/eval-contracts';
import type { PlanCredential } from './plan-forward.ts';

/** A header's single string value; a repeated header counts as absent. */
export const header = (value: string | string[] | undefined): string | undefined =>
  typeof value === 'string' ? value : undefined;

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
export const planCredential = (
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

/** A plan call: the agent's own bearer, never x-api-key or the operator key, beside its grant. */
export const planCaller = (
  request: FastifyRequest,
  nonce: string,
  gate: { operation: z.infer<typeof modelOperationSchema>; localPlanSecrets: boolean },
) => {
  const authorization = request.headers.authorization;
  const accountId = header(request.headers['chatgpt-account-id']);
  const refusal = planRouteRefusal(gate.localPlanSecrets, gate.operation, {
    grant: nonce,
    authorization,
    accountId,
  });
  if (refusal) {
    throw new ApiError(refusal.status, refusal.code, refusal.message);
  }
  if (authorization === undefined) {
    throw new ApiError(401, 'MODEL_GRANT_INVALID', 'A plan bearer credential is required.');
  }
  // Forward the caller's header value unchanged; the refusal check is only a presence check.
  return { nonce, authorization, accountId };
};
