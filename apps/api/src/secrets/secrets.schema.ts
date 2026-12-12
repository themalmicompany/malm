import { z } from 'zod';
import { secretValueSchema, secretHttpsUrlSchema } from '@malm/contracts';
export const keyFileSchema = z.strictObject({
  active: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u),
  keys: z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u), z.string().regex(/^[a-f0-9]{64}$/u)),
});
/** A static secret's one value, or an OAuth client secret, beside OAuth's own state. */
export const credentialsPayloadSchema = z.strictObject({
  value: secretValueSchema.optional(),
  history: z.array(secretValueSchema).max(128),
  authorization: z
    .strictObject({
      issuer: secretHttpsUrlSchema,
      client_id: z.string().min(1).max(512),
      client_auth: z.enum(['none', 'client_secret_basic', 'client_secret_post']),
      client_secret: secretValueSchema.optional(),
      scopes: z.array(z.string()).max(32),
      metadata: z.json(),
    })
    .optional(),
  oauth: z
    .strictObject({
      access_token: secretValueSchema.optional(),
      refresh_token: secretValueSchema.optional(),
      expires_at: z.number().optional(),
      session: z
        .strictObject({
          state: z.string().max(8192).optional(),
          verifier: z.string().max(256).optional(),
          device_code: secretValueSchema.optional(),
          expires_at: z.number(),
          next_poll_at: z.number().optional(),
          interval_seconds: z.number().int().min(1).max(3600).optional(),
        })
        .optional(),
    })
    .optional(),
});
export const oauthStateSchema = z.strictObject({
  org_id: z.string(),
  /** The Better Auth user id when a built-in CLI principal started the flow. */
  built_in_user_id: z.string().min(1).max(256).optional(),
  id: z.string(),
  revision: z.number().int().positive(),
  nonce: z.string(),
  expires_at: z.number(),
});
export const oauthWireStateSchema = z.strictObject({
  key_id: z.string(),
  encrypted_token: z.string().max(8192),
});
