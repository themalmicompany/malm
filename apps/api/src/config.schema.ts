import { z } from 'zod';
import { cliVersionSchema } from './cli-version.schema.ts';
import { blankIsUnset } from './env.schema.ts';
export const apiConfigSchema = z.object({
  DATABASE_URL: z.url(),
  CONNECTION_OAUTH_REDIRECT_URI: z
    .url()
    .refine((value) => {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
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
