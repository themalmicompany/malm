import { z } from 'zod';
import { apiKeySchema } from './account.schema.ts';
import { apiOrigin } from './client.ts';

export const deviceErrorSchema = z.object({ error: z.string() });

const verificationUriSchema = z.url().refine((value) => {
  try {
    // Validate the authority with the same HTTPS, userinfo and loopback rules as the API origin.
    apiOrigin(new URL('/', value).href, true);
    return true;
  } catch {
    return false;
  }
}, 'Expected an HTTPS or loopback HTTP verification URL without credentials.');

/** The built-in RFC 8628 grant's code response; `verification_uri` is shown verbatim. */
export const builtInDeviceCodeSchema = z.object({
  device_code: apiKeySchema,
  user_code: z.string().regex(/^[A-Za-z0-9-]{4,32}$/u),
  verification_uri: verificationUriSchema,
  verification_uri_complete: z.string().optional(),
  expires_in: z.number().int().min(1).max(3600),
  interval: z.number().int().min(1).max(60),
});
/** The built-in access/refresh pair; `expires_in` is the access token's lifetime. */
export const builtInTokenPairSchema = z.object({
  access_token: apiKeySchema.max(8186),
  refresh_token: apiKeySchema.max(8186),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().min(1),
  refresh_expires_in: z.number().int().min(0),
});
