import { z } from 'zod';

/**
 * A key's display name. The plugin caps names at 32 characters, so the public
 * contract matches that bound rather than accepting a longer name the plugin
 * would refuse.
 */
export const apiKeyNameSchema = z.string().min(1).max(32);

/** The key id the plugin generates (URL-safe, 32 characters). */
export const apiKeyIdSchema = z.string().min(1).max(128);

/** `POST /v1/orgs/:org/api-keys` request body. */
export const apiKeyCreateSchema = z.strictObject({ name: apiKeyNameSchema });

/**
 * A created organization API key. `key` is the secret and appears in this one
 * response only; nothing else ever returns it, and the server never logs it.
 */
export const apiKeyCreatedSchema = z.strictObject({
  id: apiKeyIdSchema,
  name: apiKeyNameSchema,
  start: z.string().min(1),
  key: z.string().min(1),
  created_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
});

/** One key in a list; no secret and no hash. */
export const apiKeyMetadataSchema = z.strictObject({
  id: apiKeyIdSchema,
  name: apiKeyNameSchema,
  start: z.string().min(1),
  created_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
  last_used_at: z.iso.datetime().nullable(),
});

/** `GET /v1/orgs/:org/api-keys` response. */
export const apiKeyListSchema = z.strictObject({
  items: z.array(apiKeyMetadataSchema),
  next_cursor: z.string().nullable(),
});

/** Route parameter naming the key for `DELETE /v1/orgs/:org/api-keys/:keyId`. */
export const apiKeyParamsSchema = z.object({ keyId: apiKeyIdSchema });

export type ApiKeyCreated = z.infer<typeof apiKeyCreatedSchema>;
export type ApiKeyList = z.infer<typeof apiKeyListSchema>;
