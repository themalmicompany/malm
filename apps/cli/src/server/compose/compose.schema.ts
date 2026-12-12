import { z } from 'zod';

/** Base64url, with no padding and nothing a compose file or a URL would read as syntax. */
const secret = (minimum: number, maximum: number) =>
  z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${String(minimum)},${String(maximum)}}$`, 'u'));

/** An absolute host path; compose passes bind sources to the daemon as written. */
const absolutePath = z.string().startsWith('/');

/**
 * The values `malm.env` carries into the compose project. The file is the only
 * place these live: the generated ones are written on the first `up` and read
 * back on every later one, because the database keeps the passwords it was
 * created with.
 */
export const composeEnvSchema = z.strictObject({
  MALM_API_IMAGE: z.string().min(1),
  MALM_CONTROLLER_IMAGE: z.string().min(1),
  MALM_COMPUTE_IMAGE: z.string().min(1),
  MALM_POSTGRES_IMAGE: z.string().min(1),
  MALM_OBJECT_STORE_IMAGE: z.string().min(1),
  MALM_PORT: z.coerce.number().int().min(1024).max(65535),
  MALM_ORIGIN: z.url(),
  MALM_HOME: absolutePath,
  MALM_DOCKER_SOCKET: absolutePath,
  // The installing user, so the services that mount the key file can read it.
  MALM_UID: z.coerce.number().int().min(0),
  MALM_GID: z.coerce.number().int().min(0),
  MALM_POSTGRES_MIGRATOR_PASSWORD: secret(24, 128),
  MALM_API_DATABASE_PASSWORD: secret(24, 128),
  MALM_OPERATOR_DATABASE_PASSWORD: secret(24, 128),
  MALM_CONTROLLER_DATABASE_PASSWORD: secret(24, 128),
  MALM_AUTH_DATABASE_PASSWORD: secret(24, 128),
  MALM_BETTER_AUTH_SECRET: secret(48, 128),
  MALM_OBJECT_STORE_ACCESS_KEY_ID: secret(16, 64),
  MALM_OBJECT_STORE_SECRET_ACCESS_KEY: secret(32, 128),
  MALM_MIGRATOR_DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/u }),
  MALM_CONTROLLER_ID: z.uuid(),
  MALM_RUNTIME_SHA256: z.string().regex(/^[a-f0-9]{64}$/u),
});

export type ComposeEnv = z.infer<typeof composeEnvSchema>;

/** `docker compose ps --format json`, one object per service; older releases omit fields. */
export const composeServiceSchema = z.looseObject({
  Name: z.string().min(1),
  Service: z.string().min(1),
  State: z.string().min(1),
  Health: z.string().optional(),
  ExitCode: z.coerce.number().int().optional(),
  Status: z.string().optional(),
});

export type ComposeService = z.infer<typeof composeServiceSchema>;

const composeStatusServiceSchema = z.strictObject({
  name: z.string(),
  service: z.string(),
  state: z.string(),
  health: z.string().nullable(),
  exit_code: z.number().int().nullable(),
});

/** The stable JSON result of `malm server status` for a Compose install. */
export const composeStatusSchema = z.strictObject({
  runtime: z.literal('compose'),
  state: z.union([
    z.strictObject({ exists: z.literal(false) }),
    z.strictObject({
      exists: z.literal(true),
      phase: z.enum(['in_progress', 'complete']),
      port: z.number().int(),
      origin: z.url(),
      profile: z.literal('local'),
    }),
  ]),
  compose: z.strictObject({
    directory: z.string().min(1),
    running: z.boolean(),
  }),
  services: z.array(composeStatusServiceSchema),
  api: z.strictObject({
    origin: z.union([z.null(), z.url()]),
    reachable: z.boolean(),
    // `COMPOSE_API_UNREACHABLE` keeps the snapshot and makes the command exit non-zero.
    error: z.string().optional(),
  }),
  warnings: z.array(z.string().min(1)).min(1).optional(),
});

export type ComposeStatus = z.infer<typeof composeStatusSchema>;

/**
 * The parts of the shipped `compose.yaml` this CLI relies on. The file carries
 * more than this; the schema keeps the project name, the services and the two
 * mounts that must not drift.
 */
export const composeTemplateSchema = z.looseObject({
  name: z.literal('malm-server'),
  services: z.looseObject({
    'object-store': z.looseObject({ command: z.array(z.string()).min(1) }),
    controller: z.looseObject({ volumes: z.array(z.string()) }),
  }),
});
