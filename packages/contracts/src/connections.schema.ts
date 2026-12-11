import { z } from 'zod';
import { resourceIdSchema } from './platform/identity.schema.ts';

/**
 * Name eval config uses to reference a connection; unique per organization among
 * non-retired connections.
 */
export const connectionNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
/**
 * Names the platform reserves for infrastructure or model grants. A connection
 * value must never shadow one, so the rule lives here and is shared by the
 * trial controller's credential admission.
 */
export const isReservedEnvironmentName = (name: string): boolean =>
  /DATABASE|S3_|HCLOUD|KUBECONFIG/u.test(name) ||
  /^TRIAL_MODEL_KEY(?:_|$)/u.test(name) ||
  name === 'MALM_REVIEWER_NONCE';
/**
 * Credential field name. Rejects `__proto__`, `prototype` and `constructor` so
 * values can be stored as plain object keys.
 */
export const connectionFieldSchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u)
  .refine((value) => !['constructor', 'prototype', '__proto__'].includes(value));
/** Maximum length of a single credential value: 16 KiB, in UTF-16 code units. */
export const connectionValueLengthLimit = 16 * 1024;
export const connectionValueSchema = z
  .string()
  .min(1)
  .max(connectionValueLengthLimit)
  .refine((value) => !value.includes('\0'));
/** Static credential values keyed by field, capped at 16 fields and 64 KiB encoded. */
export const connectionValuesSchema = z
  .record(connectionFieldSchema, connectionValueSchema)
  .refine(
    (value) =>
      Object.keys(value).length <= 16 &&
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= 65536,
    'At most 16 credential fields and 64 KiB are supported.',
  );
/** Exact HTTPS origin with no credentials; one allowed connection destination. */
export const connectionOriginSchema = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === 'https:' && url.origin === value && !url.username && !url.password;
}, 'Choose an exact HTTPS origin without credentials.');
/** HTTPS URL without embedded credentials or a fragment, for OAuth metadata and endpoints. */
export const connectionHttpsUrlSchema = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
}, 'Choose an HTTPS URL without credentials or a fragment.');
const staticConnectionAuthSchema = z.strictObject({
  type: z.literal('static'),
  fields: z.array(connectionFieldSchema).min(1).max(16),
});
const oauthConnectionAuthSchema = z.strictObject({
  type: z.literal('oauth2'),
  issuer: connectionHttpsUrlSchema.optional(),
  client_id: z.string().min(1).max(512).optional(),
  flow: z.enum(['authorization_code', 'device_code', 'client_credentials']),
  scopes: z
    .array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/u))
    .max(32)
    .default([]),
  resource: connectionHttpsUrlSchema.optional(),
  client_auth: z.enum(['none', 'client_secret_basic', 'client_secret_post']).default('none'),
});
type OAuthConnectionAuth = z.infer<typeof oauthConnectionAuthSchema>;
const unsupportedOAuthClient = (auth: OAuthConnectionAuth) =>
  (!auth.issuer && !auth.resource) ||
  (auth.client_id && !auth.issuer) ||
  (!auth.client_id && (auth.flow !== 'authorization_code' || auth.client_auth !== 'none'));
/**
 * Static fields or OAuth 2.0. Without `client_id`, OAuth must use
 * `authorization_code`, `client_auth: 'none'` and an `issuer` or `resource`; a
 * `client_id` requires `issuer`.
 */
export const connectionAuthSchema = z
  .discriminatedUnion('type', [staticConnectionAuthSchema, oauthConnectionAuthSchema])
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
/** Origins the connection's credentials may be sent to. */
export const connectionScopeSchema = z.strictObject({
  destinations: z.array(connectionOriginSchema).min(1).max(16),
});
/**
 * Credential file path under `/home/malm` or `/workspace/.credentials`, with no
 * traversal, empty segments or trailing slash.
 */
export const connectionFilePathSchema = z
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
 * Who receives a connection's value. Only `trial` is delivered today, into the
 * trial for the interface under test; `model` and `sandbox` are stored for later
 * use by model calls and the sandbox provider. eval.json may reference only
 * `trial` connections.
 */
export const connectionUseSchema = z.enum(['trial', 'model', 'sandbox']);
export type ConnectionUse = z.infer<typeof connectionUseSchema>;
/** Result of the last authorization check for a connection. */
export const connectionCheckSchema = z.enum([
  'not_checked',
  'authorized',
  'reconnect_required',
  'unavailable',
]);
/** Connection record returned by the API; credentials never appear here. */
export const connectionMetadataSchema = connectionScopeSchema.extend({
  id: resourceIdSchema,
  org_id: resourceIdSchema,
  name: connectionNameSchema,
  use: connectionUseSchema,
  auth: connectionAuthSchema,
  fields: z.array(connectionFieldSchema).max(16),
  revision: z.number().int().positive(),
  status: z.enum(['active', 'disabled']),
  check_status: connectionCheckSchema,
  checked_at: z.iso.datetime().nullable(),
});
/** Create-connection request body; credentials are encrypted and never returned. */
export const connectionCreateSchema = connectionScopeSchema.extend({
  id: resourceIdSchema.optional(),
  name: connectionNameSchema,
  use: connectionUseSchema,
  auth: connectionAuthSchema,
  credentials: connectionValuesSchema,
});
/** Revision guard for replacing credentials or deleting an existing connection. */
export const connectionChangeSchema = z.strictObject({
  expected_revision: z.number().int().positive(),
});
/** New credentials for a connection, with the `connectionChangeSchema` revision guard. */
export const connectionReplaceSchema = connectionChangeSchema.extend({
  credentials: connectionValuesSchema,
});
/** Connection list response, sorted by name; the API caps it at 64 items. */
export const connectionListSchema = z.strictObject({
  items: z.array(connectionMetadataSchema).max(64),
  next_cursor: z.string().nullable(),
});
/** Route parameter naming the connection for connection endpoints. */
export const connectionParamsSchema = z.object({ connectionId: resourceIdSchema });
/** Environment variables delivered to a run, keyed by shell-safe names. */
export const connectionEnvironmentSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u),
  connectionValueSchema,
);
/** Credential files delivered to a run, keyed by normalized sandbox path. */
export const connectionFilesSchema = z.record(connectionFilePathSchema, connectionValueSchema);
/**
 * Connection material resolved for a worker or trial: environment, files and
 * values to redact, plus the MCP OAuth credential variable.
 */
export const connectionDeliverySchema = z.strictObject({
  mcp_oauth: z
    .strictObject({ credential_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u) })
    .optional(),
  environment: connectionEnvironmentSchema,
  files: connectionFilesSchema,
  redaction_values: z.array(connectionValueSchema).max(256),
});
/** Request body for starting or polling connection OAuth, guarding the revision the caller read. */
export const connectionOAuthStartSchema = z.strictObject({
  expected_revision: z.number().int().positive(),
});
/** OAuth start or poll receipt: pending consent details, or the authorized state. */
export const connectionOAuthStartReceiptSchema = z.strictObject({
  status: z.enum(['pending', 'authorized']),
  authorization_url: connectionHttpsUrlSchema.optional(),
  verification_uri: connectionHttpsUrlSchema.optional(),
  user_code: z.string().max(128).optional(),
  expires_at: z.iso.datetime().optional(),
  interval_seconds: z.number().int().min(1).max(3600).optional(),
});
