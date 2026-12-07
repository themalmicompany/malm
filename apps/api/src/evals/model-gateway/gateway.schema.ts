import { z } from 'zod';
import {
  sha256Schema,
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
export const modelRedisEpochSchema = z.string().regex(/^[a-f0-9]{40}$/u);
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
    allocation_id: z.uuid(),
    redis_run_id: modelRedisEpochSchema,
    calls: z.number().int().positive(),
    tokens: z.number().int().positive(),
    iat: z.number().int().positive(),
    exp: z.number().int().positive(),
  })
  .strict();
export const modelGrantSchema = z.union([
  modelScopeSchema.extend(modelClaimsSchema.shape).strict(),
  controllerModelScopeSchema
    .extend({
      ...modelClaimsSchema.shape,
      calls: z.number().int().nonnegative(),
      tokens: z.number().int().nonnegative(),
    })
    .strict()
    .refine(
      ({ calls, tokens, purpose }) =>
        (calls > 0 && tokens > 0) ||
        (calls === 0 && tokens === 0 && (purpose === 'task' || purpose === 'judge')),
    ),
]);
export const modelBudgetSchema = z
  .object({
    calls: z.number().int().nonnegative().max(1000),
    tokens: z.number().int().nonnegative().max(10000000),
    last_request_sha256: sha256Schema.optional(),
    allocation: z
      .object({
        id: z.uuid(),
        state: z.enum(['pending', 'active']),
        redis_run_id: modelRedisEpochSchema.optional(),
      })
      .strict()
      .optional(),
    in_flight: z
      .object({
        id: z.uuid(),
        state: z.enum(['reserved', 'dispatched', 'uncertain']),
        requests: z.record(z.uuid(), z.enum(['reserved', 'dispatched', 'uncertain'])).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(({ calls, tokens }) => (calls === 0) === (tokens === 0));
export const modelRowSchema = z.object({
  org_id: z.uuid(),
  model_budget: modelBudgetSchema,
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
export const cacheControlSchema = z
  .object({ type: z.literal('ephemeral'), ttl: z.enum(['5m', '1h']).optional() })
  .strict();
export const textBlockSchema = z
  .object({
    type: z.literal('text'),
    text: z.string(),
    cache_control: cacheControlSchema.optional(),
  })
  .strict();
export const toolUseSchema = z
  .object({
    type: z.literal('tool_use'),
    id: z.string(),
    name: z.string(),
    input: z.record(z.string(), z.json()),
    caller: z
      .object({ type: z.literal('direct') })
      .strict()
      .optional(),
    cache_control: cacheControlSchema.optional(),
  })
  .strict();
export const toolResultSchema = z
  .object({
    type: z.literal('tool_result'),
    tool_use_id: z.string(),
    content: z.union([z.string(), z.array(textBlockSchema)]).optional(),
    is_error: z.boolean().optional(),
    cache_control: cacheControlSchema.optional(),
  })
  .strict();
export const thinkingBlockSchema = z
  .object({ type: z.literal('thinking'), thinking: z.string(), signature: z.string() })
  .strict();
export const redactedBlockSchema = z
  .object({ type: z.literal('redacted_thinking'), data: z.string() })
  .strict();
export const contentBlockSchema = z.discriminatedUnion('type', [
  textBlockSchema,
  toolUseSchema,
  toolResultSchema,
  thinkingBlockSchema,
  redactedBlockSchema,
]);
export const thinkingContextEditSchema = z
  .object({ type: z.literal('clear_thinking_20251015'), keep: z.literal('all') })
  .strict();
export const anthropicOutputConfigSchema = z
  .object({ effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']) })
  .strict();
export const anthropicConversationMessageSchema = z
  .object({
    role: z.enum(['user', 'assistant']),
    content: z.union([z.string(), z.array(contentBlockSchema)]),
    output_config: anthropicOutputConfigSchema.optional(),
  })
  .strict();
export const anthropicSystemMessageSchema = z
  .object({
    role: z.literal('system'),
    content: z.union([z.string(), z.array(textBlockSchema).min(1)]),
    output_config: anthropicOutputConfigSchema.optional(),
  })
  .strict();
export const anthropicMessageSchema = z.discriminatedUnion('role', [
  anthropicConversationMessageSchema,
  anthropicSystemMessageSchema,
]);
export const anthropicMessagesSchema = z
  .array(anthropicMessageSchema)
  .min(1)
  .max(1000)
  .superRefine((messages, context) => {
    for (const [index, message] of messages.entries()) {
      if (
        message.role === 'system' &&
        (messages[index - 1]?.role !== 'user' ||
          (index < messages.length - 1 && messages[index + 1]?.role !== 'assistant'))
      ) {
        context.addIssue({
          code: 'custom',
          path: [index],
          message:
            'Mid-conversation system text must follow a user and precede an assistant or end the request.',
        });
      }
    }
  });
export const anthropicRequestSchema = z
  .object({
    model: z.string().min(1),
    max_tokens: z.number().int().min(1).max(128000),
    stream: z.boolean().default(false),
    messages: anthropicMessagesSchema,
    system: z.union([z.string(), z.array(textBlockSchema)]).optional(),
    tools: z
      .array(
        z
          .object({
            name: z.string().min(1),
            description: z.string().optional(),
            input_schema: z.record(z.string(), z.json()),
            cache_control: cacheControlSchema.optional(),
            strict: z.boolean().optional(),
            defer_loading: z.boolean().optional(),
          })
          .strict(),
      )
      .max(128)
      .optional(),
    tool_choice: z
      .object({
        type: z.enum(['auto', 'any', 'tool', 'none']),
        name: z.string().optional(),
        disable_parallel_tool_use: z.boolean().optional(),
      })
      .strict()
      .optional(),
    metadata: z
      .object({ user_id: z.string().max(512) })
      .strict()
      .optional(),
    stop_sequences: z.array(z.string()).max(16).optional(),
    temperature: z.number().min(0).max(1).optional(),
    top_p: z.number().min(0).max(1).optional(),
    top_k: z.number().int().nonnegative().optional(),
    thinking: z
      .object({
        type: z.enum(['enabled', 'disabled', 'adaptive']),
        display: z.enum(['summarized', 'omitted', 'updates']).optional(),
        budget_tokens: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    context_management: z
      .object({ edits: z.array(thinkingContextEditSchema).min(1).max(1) })
      .strict()
      .optional(),
    output_config: anthropicOutputConfigSchema.optional(),
    cache_control: cacheControlSchema.optional(),
    service_tier: z.literal('standard_only').optional(),
  })
  .strict();
export { modelErrorCodeSchema } from '@malm/contracts';
export const modelChunkSchema = z.instanceof(Uint8Array);
export const redisReservationSchema = z.coerce.number().int();
export const modelRedisBudgetSchema = z
  .object({
    calls: z.string().regex(/^[0-9]+$/u),
    tokens: z.string().regex(/^[0-9]+$/u),
    redis_run_id: modelRedisEpochSchema,
    in_flight: z.uuid().optional(),
    last_request_sha256: sha256Schema.optional(),
  })
  .strict();
export const modelRedisStoredBudgetSchema = modelRedisBudgetSchema
  .catchall(z.literal('1'))
  .superRefine((value, context) => {
    const known = new Set(['calls', 'tokens', 'redis_run_id', 'in_flight', 'last_request_sha256']);
    const seen = Object.keys(value).filter((key) => !known.has(key));
    if (seen.length > 1000 || seen.some((key) => !/^seen:[a-f0-9]{64}$/u.test(key))) {
      context.addIssue({ code: 'custom', message: 'Invalid model request fingerprint inventory.' });
    }
  });

export const modelRedisOptionsSchema = z.object({
  maxRetriesPerRequest: z.literal(0),
  enableOfflineQueue: z.literal(false),
  commandTimeout: z.number().int().min(1).max(1000),
  connectTimeout: z.number().int().min(1).max(1000),
});

export const redisConfigValuesSchema = z.array(z.string()).length(8);
export const modelRedisPersistenceSchema = z
  .object({
    appendonly: z.literal('yes'),
    appendfsync: z.literal('always'),
    maxmemory: z
      .string()
      .regex(/^[0-9]+$/u)
      .refine((value) => Number.isSafeInteger(Number(value)) && Number(value) > 0),
    'maxmemory-policy': z.literal('noeviction'),
  })
  .strict();

export const controllerModelNonceRowSchema = controllerModelGrantRowSchema.extend({
  issued_at: z.number().positive(),
});
export const modelRedisServerTimeSchema = z.coerce
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
export const modelRedisUptimeSchema = z.coerce.number().int().nonnegative();

/** The few fields of a provider error document the gateway reads; the rest is ignored. */
export const providerErrorSchema = z.object({
  error: z.object({
    message: z.string().optional(),
    type: z.string().optional(),
    code: z.string().nullish(),
  }),
});
