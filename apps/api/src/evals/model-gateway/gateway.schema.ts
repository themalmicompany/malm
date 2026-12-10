import { z } from 'zod';
import {
  trialSelectionSchema,
  evalAgentSchema,
  reviewAgentsSchema,
  modelProviderSchema,
  modelOperationSchema,
  hostedEvalConfigSchema,
} from '@malm/eval-contracts';
export const modelScopeSchema = z
  .object({
    worker_id: z.uuid(),
    token_version: z.number().int().positive(),
    execution_id: z.uuid(),
    request_id: z.uuid(),
    owner_epoch: z.number().int().positive(),
    trial_id: z.string().min(1).max(120),
    attempt: z.number().int().positive(),
    provider: modelProviderSchema,
    model: z.string().min(1).max(120),
    operation: modelOperationSchema,
    purpose: z.literal('judge').optional(),
  })
  .strict();
export const controllerCredentialPolicySchema = z
  .object({
    reference: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/u),
    revision: z.number().int().positive(),
    purpose: z.literal('product-test'),
    destination: z
      .url()
      .refine((value) => new URL(value).protocol === 'https:' && value === new URL(value).origin),
  })
  .strict();
export const controllerModelScopeSchema = modelScopeSchema
  .omit({ worker_id: true, token_version: true, owner_epoch: true, purpose: true })
  .extend({
    runtime: z.literal('kubernetes_v1'),
    org_id: z.uuid(),
    controller_id: z.uuid(),
    controller_epoch: z.number().int().positive(),
    purpose: z.enum(['task', 'judge', 'analysis']),
    credential_policy: z.array(controllerCredentialPolicySchema).max(64).optional(),
    // Set only for a Claude plan execution. A key-substituting grant omits it,
    // and a plan grant may use only the caller-credential passthrough route.
    plan_auth: z.literal(true).optional(),
  })
  .strict();
export const authorizedModelScopeSchema = z.union([modelScopeSchema, controllerModelScopeSchema]);
const modelClaimsSchema = z
  .object({
    issuer: z.literal('malm-model'),
    audience: z.literal('malm-worker-model'),
    org_id: z.uuid(),
    action_revision: z.number().int().positive(),
    iat: z.number().int().positive(),
    exp: z.number().int().positive(),
  })
  .strict();
export const modelGrantSchema = z.union([
  modelScopeSchema.extend(modelClaimsSchema.shape).strict(),
  controllerModelScopeSchema.extend(modelClaimsSchema.shape).strict(),
]);
export const modelRowSchema = z.object({
  org_id: z.uuid(),
  action_revision: z.number().int().positive(),
  selected_trials: z.array(trialSelectionSchema),
  config_snapshot: z.object({ agents: z.array(evalAgentSchema) }),
});
export const controllerModelRowSchema = z.object({
  config_snapshot: hostedEvalConfigSchema,
  review_agents: reviewAgentsSchema,
  live: z.boolean(),
  owned: z.boolean(),
  action_revision: z.number().int().positive(),
});
export const controllerModelGrantRowSchema = z.object({ scope: controllerModelScopeSchema });
// The gateway checks only the fields it routes on; the provider
// validates the rest, so every field a coding agent sends passes through.
export const anthropicRequestSchema = z.looseObject({
  model: z.string().min(1),
  max_tokens: z.number().int().positive(),
  stream: z.boolean().default(false),
});
export { modelErrorCodeSchema } from '@malm/contracts';
export const modelChunkSchema = z.instanceof(Uint8Array);
/** The few fields of a provider error document the gateway reads; the rest is ignored. */
export const providerErrorSchema = z.object({
  error: z.object({
    message: z.string().optional(),
    type: z.string().optional(),
    code: z.string().nullish(),
  }),
});
