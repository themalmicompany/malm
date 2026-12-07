import { z } from 'zod';
import { cliVersionSchema } from './cli-version.schema.ts';
import { blankIsUnset } from './env.schema.ts';
// RFC 8252 loopback hosts; `URL.hostname` keeps the brackets on IPv6.
const isLoopbackHost = (hostname: string): boolean =>
  ['127.0.0.1', '[::1]', 'localhost'].includes(hostname);

export const apiConfigShape = z.object({
  DATABASE_URL: z.url(),
  CONNECTION_OAUTH_REDIRECT_URI: z
    .url()
    .refine((value) => {
      const url = new URL(value);
      return (
        (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname))) &&
        url.pathname === '/v1/connections/oauth/callback' &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    })
    .optional(),
  CONNECTION_KEYS_FILE: z.string().min(1).optional(),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.url().optional(),
  S3_ENDPOINT: z.url(),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_BUCKET: z.string().default('malm-local-evidence'),
  S3_PUBLICATION_BUCKET: z.string().min(1).default('malm-publications'),
  AUTH_DATABASE_URL: z.url(),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),
  MIN_CLI_VERSION: blankIsUnset(cliVersionSchema),
  API_HOST: z.string().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3100),
  API_PRIVATE_HOST: z.string().default('127.0.0.1'),
  API_PRIVATE_PORT: z.coerce.number().int().min(1).max(65535).default(3101),
  /** Local-only: accept Claude plan submissions that a CLI-owned Secret backs. */
  LOCAL_PLAN_SECRETS: z.enum(['0', '1']).default('0'),
  /**
   * Comma-separated models this server's gateway serves; blank means none.
   * Unset skips the check (deployments that do not declare it).
   */
  EXECUTION_MODELS: z.string().optional(),
  /** Comma-separated models a provider key serves (reviews and analysis route through them); unset skips the check. */
  REVIEW_MODELS: z.string().optional(),
});

/** Loopback http is for the local server only: `malm server up` always sets LOCAL_PLAN_SECRETS=1, plan or not. */
export const apiConfigSchema = apiConfigShape.superRefine((config, context) => {
  const redirect = config.CONNECTION_OAUTH_REDIRECT_URI;
  if (redirect?.startsWith('http:') && config.LOCAL_PLAN_SECRETS !== '1') {
    context.addIssue({
      code: 'custom',
      path: ['CONNECTION_OAUTH_REDIRECT_URI'],
      message: 'CONNECTION_OAUTH_REDIRECT_URI may use http only on the local server.',
    });
  }
});

export const runtimeRoleSchema = z.object({
  owns_no_tables: z.boolean(),
  unprotected_tables: z.array(z.string()),
  malm_tables: z.number().int(),
  auth_grant_offenders: z.array(z.string()),
});
export const migrationRowSchema = z.object({ version: z.string(), sha256: z.string() });

export const migrationJournalSchema = z.object({
  entries: z
    .array(
      z.object({ idx: z.number().int().nonnegative(), tag: z.string().regex(/^\d{3,}_[a-z_]+$/u) }),
    )
    .min(1),
});
