import { z } from 'zod';
import { modelOperationSchema, modelProviderSchema } from './route.schema.ts';

/**
 * One operator provider route: the pinned vendor origin, its wire protocol and
 * the exact wire models the gateway may call with the route's key.
 */
export const modelProviderConfigSchema = z
  .object({
    provider: modelProviderSchema,
    operation: modelOperationSchema,
    providerUrl: z.url(),
    providerKey: z.string().min(1),
    allowedModels: z.array(z.string().min(1)).min(1).max(16),
  })
  .strict();

/**
 * The operator model gateway configuration stored at `gateway.json`. The
 * gateway and the CLI that provisions it share this one schema.
 */
export const modelConfigSchema = z
  .object({
    signingKey: z.string().min(32),
    // Empty for a local plan-only gateway; the plan route never uses a provider key.
    providers: z.array(modelProviderConfigSchema).max(8),
    // Accept older operator snapshots. These fields no longer control requests.
    timeoutMs: z.number().optional(),
    maxInFlight: z.number().optional(),
    maxBodyBytes: z.number().optional(),
    maxResponseBytes: z.number().optional(),
  })
  .superRefine((config, context) => {
    const keys = config.providers.map((route) => `${route.provider}:${route.operation}`);
    if (new Set(keys).size !== keys.length) {
      context.addIssue({ code: 'custom', message: 'Each provider/protocol route must be unique.' });
    }
  });
