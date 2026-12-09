import { z } from 'zod';

/** The profile a command uses when `--profile` is absent. */
export const defaultProfile = 'default';

export const accountOptionsSchema = z.object({
  apiOrigin: z.string().optional(),
  profile: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u)
    .default(defaultProfile),
  // Organization ids are lowercase on the server; z.uuid() also accepts uppercase.
  org: z
    .uuid()
    .transform((id) => id.toLowerCase())
    .optional(),
  allowLoopbackHttp: z.boolean().default(false),
});
export const apiKeySchema = z.string().min(1).max(8192).regex(/^\S+$/u);
const accountBinding = { origin: z.string(), organization_id: z.uuid() };
const savedKeyAccountSchema = z.strictObject({
  schema_version: z.literal(1),
  ...accountBinding,
  api_key: apiKeySchema,
});
/** A built-in device-grant login: the pair plus the access token's expiry. */
const savedDeviceAccountSchema = z.strictObject({
  schema_version: z.literal(3),
  ...accountBinding,
  access_token: apiKeySchema,
  refresh_token: apiKeySchema,
  access_expires_at: z.iso.datetime(),
});
export const savedAccountSchema = z.discriminatedUnion('schema_version', [
  savedKeyAccountSchema,
  savedDeviceAccountSchema,
]);
