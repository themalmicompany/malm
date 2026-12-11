import { z } from 'zod';
import { resourceIdSchema } from './platform/identity.schema.ts';

/**
 * Name eval config uses to reference a secret; unique per organization among
 * non-retired secrets.
 */
export const secretNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
/**
 * Names the platform reserves for infrastructure or model grants. A secret
 * value must never shadow one, so the rule lives here and is shared by the
 * trial controller's credential admission.
 */
export const isReservedEnvironmentName = (name: string): boolean =>
  /DATABASE|S3_|HCLOUD|KUBECONFIG/u.test(name) ||
  /^TRIAL_MODEL_KEY(?:_|$)/u.test(name) ||
  name === 'MALM_REVIEWER_NONCE';
/** Maximum length of a single credential value: 16 KiB, in UTF-16 code units. */
export const secretValueLengthLimit = 16 * 1024;
export const secretValueSchema = z
  .string()
  .min(1)
  .max(secretValueLengthLimit)
  .refine((value) => !value.includes('\0'));
/** Exact HTTPS origin with no credentials; one allowed secret destination. */
export const secretOriginSchema = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === 'https:' && url.origin === value && !url.username && !url.password;
}, 'Choose an exact HTTPS origin without credentials.');
/** HTTPS URL without embedded credentials or a fragment, for OAuth metadata and endpoints. */
export const secretHttpsUrlSchema = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
}, 'Choose an HTTPS URL without credentials or a fragment.');
const staticSecretAuthSchema = z.strictObject({ type: z.literal('static') });
const oauthSecretAuthSchema = z.strictObject({
  type: z.literal('oauth2'),
  issuer: secretHttpsUrlSchema.optional(),
  client_id: z.string().min(1).max(512).optional(),
  flow: z.enum(['authorization_code', 'device_code', 'client_credentials']),
  scopes: z
    .array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/u))
    .max(32)
    .default([]),
  resource: secretHttpsUrlSchema.optional(),
  client_auth: z.enum(['none', 'client_secret_basic', 'client_secret_post']).default('none'),
});
type OAuthSecretAuth = z.infer<typeof oauthSecretAuthSchema>;
const unsupportedOAuthClient = (auth: OAuthSecretAuth) =>
  (!auth.issuer && !auth.resource) ||
  (auth.client_id && !auth.issuer) ||
  (!auth.client_id && (auth.flow !== 'authorization_code' || auth.client_auth !== 'none'));
/**
 * One static value or OAuth 2.0. Without `client_id`, OAuth must use
 * `authorization_code`, `client_auth: 'none'` and an `issuer` or `resource`; a
 * `client_id` requires `issuer`.
 */
export const secretAuthSchema = z
  .discriminatedUnion('type', [staticSecretAuthSchema, oauthSecretAuthSchema])
  .superRefine((auth, context) => {
    if (auth.type !== 'oauth2') {
      return;
    }
    if (unsupportedOAuthClient(auth)) {
      context.addIssue({
        code: 'custom',
        message:
          'Automatic MCP OAuth requires a resource URL and browser consent with a public client. Otherwise supply the issuer and registered client ID.',
      });
    }
  });
/**
 * Origins a secret's value may be sent to. Only `trial` secrets have them, and
 * they need at least one; `model` and `sandbox` secrets have none.
 */
export const secretScopeSchema = z.strictObject({
  destinations: z.array(secretOriginSchema).max(16),
});
/**
 * Credential file path under `/home/malm` or `/workspace/.credentials`, with no
 * traversal, empty segments or trailing slash.
 */
export const secretFilePathSchema = z
  .string()
  .max(512)
  .refine(
    (value) =>
      /^(?:\/home\/malm\/|\/workspace\/\.credentials\/)[A-Za-z0-9_./-]+$/u.test(value) &&
      !value
        .split('/')
        .slice(1)
        .some((part) => part === '..' || part === '.' || part === '') &&
      !value.endsWith('/'),
    'Credential files must be normalized paths under /home/malm or /workspace/.credentials.',
  );
/**
 * Who receives a secret's value. Only `trial` is delivered today, into the
 * trial for the interface under test; `model` and `sandbox` are stored for later
 * use by model calls and the sandbox provider. eval.json may reference only
 * `trial` secrets.
 */
export const secretUseSchema = z.enum(['trial', 'model', 'sandbox']);
export type SecretUse = z.infer<typeof secretUseSchema>;
/** Result of the last authorization check for a secret. */
export const secretCheckSchema = z.enum([
  'not_checked',
  'authorized',
  'reconnect_required',
  'unavailable',
]);
/** Secret record returned by the API; credentials never appear here. */
export const secretMetadataSchema = secretScopeSchema.extend({
  id: resourceIdSchema,
  org_id: resourceIdSchema,
  name: secretNameSchema,
  use: secretUseSchema,
  auth: secretAuthSchema,
  revision: z.number().int().positive(),
  status: z.enum(['active', 'disabled']),
  check_status: secretCheckSchema,
  checked_at: z.iso.datetime().nullable(),
});
/**
 * Create-secret request body. `value` is the secret's one value: required for a
 * static secret, and the OAuth client secret when the client authenticates. It
 * is encrypted and never returned.
 */
export const secretCreateSchema = secretScopeSchema.extend({
  id: resourceIdSchema.optional(),
  name: secretNameSchema,
  use: secretUseSchema,
  auth: secretAuthSchema,
  value: secretValueSchema.optional(),
});
/** Revision guard for replacing credentials or deleting an existing secret. */
export const secretChangeSchema = z.strictObject({
  expected_revision: z.number().int().positive(),
});
/** A secret's new value, with the `secretChangeSchema` revision guard. */
export const secretReplaceSchema = secretChangeSchema.extend({
  value: secretValueSchema.optional(),
});
/** Secret list response, sorted by name; the API caps it at 64 items. */
export const secretListSchema = z.strictObject({
  items: z.array(secretMetadataSchema).max(64),
  next_cursor: z.string().nullable(),
});
/** Route parameter naming the secret for secret endpoints. */
export const secretParamsSchema = z.object({ secretId: resourceIdSchema });
/** Environment variables delivered to a run, keyed by shell-safe names. */
export const secretEnvironmentSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u),
  secretValueSchema,
);
/** Credential files delivered to a run, keyed by normalized sandbox path. */
export const connectionFilesSchema = z.record(secretFilePathSchema, secretValueSchema);
/**
 * Secret material resolved for a worker or trial: environment, files and
 * values to redact, plus the MCP OAuth credential variable.
 */
export const secretDeliverySchema = z.strictObject({
  mcp_oauth: z
    .strictObject({ credential_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u) })
    .optional(),
  environment: secretEnvironmentSchema,
  files: connectionFilesSchema,
  redaction_values: z.array(secretValueSchema).max(256),
});
/** Request body for starting or polling secret OAuth, guarding the revision the caller read. */
export const secretOAuthStartSchema = z.strictObject({
  expected_revision: z.number().int().positive(),
});
/** OAuth start or poll receipt: pending consent details, or the authorized state. */
export const secretOAuthStartReceiptSchema = z.strictObject({
  status: z.enum(['pending', 'authorized']),
  authorization_url: secretHttpsUrlSchema.optional(),
  verification_uri: secretHttpsUrlSchema.optional(),
  user_code: z.string().max(128).optional(),
  expires_at: z.iso.datetime().optional(),
  interval_seconds: z.number().int().min(1).max(3600).optional(),
});
