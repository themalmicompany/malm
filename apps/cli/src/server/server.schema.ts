import { z } from 'zod';
import { apiKeySchema } from '../api-client/account.schema.ts';
import { runtimeImageSchema } from './server-images.schema.ts';

/** Result of one spawned process; stdout and stderr are captured, never echoed. */
export const processResultSchema = z.object({
  code: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
});

/** `crictl images -o json`; a node with no images reports `images: null` or omits repoTags. */
export const crictlImagesSchema = z.object({
  images: z.array(z.object({ repoTags: z.array(z.string()).nullish() })).nullable(),
});

/** The first admin's identity. Never a password. */
export const serverAdminSchema = z.strictObject({
  email: z.email().max(320),
  name: z.string().min(1).max(200),
  org: z.string().min(1).max(200),
  slug: z
    .string()
    .min(1)
    .max(50)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
    .optional(),
});

export const dockerContainerIdSchema = z.string().regex(/^[a-f0-9]{64}$/u);

export const createdRegistrySchema = z.object({
  id: dockerContainerIdSchema,
  binds: z.array(z.string()).nullable(),
});

/** The Kubernetes (k3d) record `malm server up` used before Compose. */
export const k3dServerStateSchema = z
  .strictObject({
    schema_version: z.literal(2),
    runtime: z.literal('k3d'),
    cluster: z.literal('malm'),
    registry: z.literal('malm-registry'),
    registry_created: z.boolean(),
    registry_container_id: dockerContainerIdSchema.optional(),
    // `in_progress` is written before the cluster exists and before a reset, so
    // `down` and a rerun of `reset` can act on it.
    status: z.enum(['in_progress', 'ready']),
    port: z.number().int().min(1024).max(65535),
    origin: z.url(),
    profile: z.literal('local'),
    // The content tag `reset` reuses, so an interrupted reset needs no live Deployment.
    image_tag: z
      .string()
      .regex(/^sha-[a-f0-9]{12}$/u)
      .optional(),
    admin: serverAdminSchema.optional(),
    // The operator model configuration Secret this CLI created, recorded by name
    // so `down` and `reset` delete only a Secret the record owns. The record never
    // holds key material.
    model_config_secret: z.string().min(1).optional(),
    model_config_secret_created: z.boolean().optional(),
    // The gateway Service address the generated certificate was reissued for. A
    // re-run that reads the same address keeps the certificate.
    model_gateway_address: z.string().min(1).optional(),
    // The registry certificate authority in `MALM_HOME/server/pki`, and the two
    // Secrets this CLI created from it. The record never holds key material.
    pki_created: z.boolean().optional(),
    registry_secrets_created: z.boolean().optional(),
    // The owner UUID and the durable AppArmor activation marker. Written together
    // when the controller turns on; the marker is cleared only after teardown.
    controller_id: z.uuid().lowercase().optional(),
    trial_apparmor: z.enum(['required', 'local-unavailable']).optional(),
    // Why trials run without AppArmor, repeated by `server status`.
    trial_apparmor_warning: z.string().min(1).optional(),
    // The `k3d` controller, compute and preparation builder images this CLI built
    // and pushed to the local registry, by digest, and the runtime identity baked
    // into them. Written only once every push succeeded; the record never holds
    // credentials.
    controller_images: z
      .strictObject({
        controller: z
          .string()
          .regex(/^k3d-malm-registry:5000\/malm\/controller@sha256:[a-f0-9]{64}$/u),
        compute: z
          .string()
          .regex(/^k3d-malm-registry:5000\/malm\/eval\/compute@sha256:[a-f0-9]{64}$/u),
        builder: z
          .string()
          .regex(/^k3d-malm-registry:5000\/malm\/preparation-builder@sha256:[a-f0-9]{64}$/u)
          .optional(),
        runtime_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
        runtime_catalog_sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
        runtime_images: z.array(runtimeImageSchema).min(1).max(7).optional(),
      })
      .optional(),
  })
  .superRefine((state, context) => {
    // The activation marker and the owner identity are written together. A
    // record with only the marker would mint a new id against a retained volume.
    if (state.trial_apparmor !== undefined && state.controller_id === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['controller_id'],
        message: 'controller_id is required when trial_apparmor is recorded.',
      });
    }
  });

export type K3dServerState = z.infer<typeof k3dServerStateSchema>;

/** The compose record: Malm's services on the user's Docker, with no cluster. */
export const composeServerStateSchema = z.strictObject({
  schema_version: z.literal(2),
  runtime: z.literal('compose'),
  // `in_progress` is written before the project starts, so `down` and a rerun
  // of a failed `up` can act on it.
  status: z.enum(['in_progress', 'ready']),
  port: z.number().int().min(1024).max(65535),
  origin: z.url(),
  profile: z.literal('local'),
  admin: serverAdminSchema.optional(),
  // The images this install runs, so `down --remove-images` deletes what it
  // pulled or built and nothing else. The record never holds credentials.
  images: z
    .strictObject({
      api: z.string().min(1),
      controller: z.string().min(1),
      compute: z.string().min(1),
    })
    .optional(),
});

export type ComposeServerState = z.infer<typeof composeServerStateSchema>;

/** The CLI-owned record of the local server: how it runs, and its `local` profile. */
export const serverStateSchema = z.discriminatedUnion('runtime', [
  composeServerStateSchema,
  k3dServerStateSchema,
]);

export type ServerState = z.infer<typeof serverStateSchema>;

export const serverUpOptionsSchema = z.object({
  source: z.string().min(1).optional(),
  port: z.coerce.number().int().min(1024).max(65535).default(3100),
  portExplicit: z.boolean().default(false),
  runtime: z.string().optional(),
});

/** The one JSON line `create-admin` prints. `passwordSet` is false when the admin already had a sign-in. */
export const adminCreateResultSchema = z.looseObject({
  command: z.literal('create-admin'),
  organization: z.looseObject({ id: z.uuid() }),
  passwordSet: z.boolean(),
  apiKey: apiKeySchema,
});

/** The one JSON line `create-admin` prints on stderr when it fails. Never contains the link. */
export const adminErrorSchema = z.looseObject({
  code: z.string().min(1),
  message: z.string(),
});

const nextArgvSchema = z.array(z.string().min(1)).min(1);
const readinessStateSchema = z.enum(['ready', 'not-ready', 'n-a']);

/** What a trial needs from the local server; `next` is the argv that fixes a not-ready item; `<...>` entries are values to fill in. */
const serverReadinessSchema = z.strictObject({
  admin_created: z.strictObject({ ready: z.boolean(), next: nextArgvSchema.nullable() }),
  trials_enabled: z.strictObject({
    ready: z.boolean(),
    reason: z.literal('AI_PROVIDER_MISSING').nullable(),
    next: nextArgvSchema.nullable(),
  }),
  node_image: z.strictObject({
    image: readinessStateSchema.exclude(['n-a']),
    apparmor: readinessStateSchema,
    next: nextArgvSchema.nullable(),
  }),
  claude_plan: z.strictObject({ connected: z.boolean(), next: nextArgvSchema.nullable() }),
});

/** The stable JSON result of `malm server status`. */
export const serverStatusSchema = z.strictObject({
  // The Kubernetes report: an older install is the only thing it describes.
  runtime: z.union([z.literal('k3d'), z.null()]),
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
  cluster: z.strictObject({
    exists: z.boolean(),
    owned: z.boolean(),
    running: z.boolean(),
  }),
  release: z.union([
    z.null(),
    z.strictObject({
      name: z.string(),
      status: z.string(),
      revision: z.number().int(),
    }),
  ]),
  pods: z.array(
    z.strictObject({
      name: z.string(),
      ready: z.string(),
      phase: z.string(),
      restarts: z.number().int(),
    }),
  ),
  api: z.strictObject({
    origin: z.union([z.null(), z.url()]),
    reachable: z.boolean(),
    // `API_UNREACHABLE` keeps the snapshot and makes the command exit non-zero.
    error: z.string().optional(),
  }),
  // Null unless the install finished and the cluster is running, since the record alone cannot vouch for a stopped server.
  readiness: serverReadinessSchema.nullable(),
  // Present only when the install recorded a warning (such as trials running without AppArmor) or a node reports pressure.
  warnings: z.array(z.string().min(1)).min(1).optional(),
});

export type ServerStatus = z.infer<typeof serverStatusSchema>;

export const serverLogsOptionsSchema = z.object({
  /** The trial runtime id; `trialPodNameSchema` validates it for the trial target. */
  id: z.string().optional(),
  tail: z.coerce.number().int().min(1).max(100000).default(200),
  follow: z.boolean().default(false),
});

/**
 * The one pod name a trial lookup accepts: a bare runtime id, `runtime-<id>` or
 * `child-<id>`. Anything else is refused before a selector is built.
 */
export const trialPodNameSchema = z
  .string()
  .regex(/^(?:(?:runtime|child)-[a-f0-9]{32}|[a-f0-9]{32})$/u)
  .transform((value) => (/^(?:runtime|child)-/u.test(value) ? value : `runtime-${value}`));

export const serverResetOptionsSchema = z.object({
  source: z.string().min(1).optional(),
  yes: z.boolean().default(false),
});

/** One row of `helm list --output json`; Helm reports the revision as a string. */
export const helmReleaseListSchema = z.array(
  z.looseObject({
    name: z.string(),
    status: z.string(),
    revision: z.coerce.number().int(),
  }),
);

export const installMigrationJobSchema = z.object({
  metadata: z.object({
    uid: z.string().min(1),
    resourceVersion: z.string().min(1),
    deletionTimestamp: z.string().optional(),
    labels: z.object({ 'app.kubernetes.io/managed-by': z.string().optional() }).optional(),
    annotations: z
      .object({
        'meta.helm.sh/release-name': z.string().optional(),
        'meta.helm.sh/release-namespace': z.string().optional(),
      })
      .optional(),
  }),
  status: z
    .object({ conditions: z.array(z.object({ type: z.string(), status: z.string() })).optional() })
    .optional(),
});

/** The base64 `data` of a cluster Secret, as `kubectl --output json` prints it. */
export const kubernetesSecretSchema = z.object({
  data: z.record(z.string(), z.string()).optional(),
});

/** The pod fields `malm server status` and the trial lookup read from kubectl. */
export const podListSchema = z.object({
  items: z.array(
    z.object({
      metadata: z.object({ name: z.string() }),
      spec: z.object({ containers: z.array(z.unknown()) }).optional(),
      status: z
        .object({
          phase: z.string().optional(),
          containerStatuses: z
            .array(z.object({ ready: z.boolean(), restartCount: z.number().int() }))
            .optional(),
        })
        .optional(),
    }),
  ),
});

export type PodList = z.infer<typeof podListSchema>;

/** The node conditions `malm server status` reads from kubectl. */
export const nodeListSchema = z.object({
  items: z.array(
    z.object({
      metadata: z.object({ name: z.string() }),
      status: z
        .object({ conditions: z.array(z.object({ type: z.string(), status: z.string() })) })
        .optional(),
    }),
  ),
});

/** The controller Deployment fields the trial namespace lookup reads. */
export const controllerDeploymentSchema = z.object({
  spec: z.object({
    template: z.object({
      spec: z.object({
        containers: z
          .array(
            z.looseObject({
              env: z
                .array(z.looseObject({ name: z.string(), value: z.string().optional() }))
                .optional(),
            }),
          )
          .min(1),
      }),
    }),
  }),
});
