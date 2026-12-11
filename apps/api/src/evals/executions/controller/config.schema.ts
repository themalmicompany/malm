import { z } from 'zod';
import { apiConfigShape } from '../../../config.schema.ts';
import { jsonEnv } from '../../../env.schema.ts';
import { executionControllerConfigChecks } from './config.checks.ts';
import {
  sha256Schema,
  controllerScopeSchema,
  trialLaunchIntentSchema,
  kubernetesControlRequestSchema,
  controllerNoStartProofSchema,
  controllerRuntimeGroupSchema,
} from '@malm/eval-contracts';

const privateIpv4 = (a?: number, b?: number) =>
  a === 10 || (a === 172 && b !== undefined && b >= 16 && b <= 31) || (a === 192 && b === 168);
const noCredentialsQueryOrHash = (url: URL) =>
  !url.username && !url.password && !url.search && !url.hash;
const absolute = z
  .string()
  .startsWith('/')
  .max(4096)
  .regex(/^\/[A-Za-z0-9/_.-]+$/u);
const invalidEgressEntry = (cidr: string, port: number) => {
  const family = cidr.includes(':') ? z.cidrv6() : z.cidrv4();
  return !family.safeParse(cidr).success || !Number.isSafeInteger(port) || port < 1 || port > 65535;
};
/**
 * One API-server egress destination for an online child pod. The controller
 * creates the NetworkPolicy from it, so the value has one owner and one parser.
 * A ClusterIP never matches here: NetworkPolicy is evaluated after DNAT.
 */
const controllerKubeApiEgressEntrySchema = z
  .string()
  .max(64)
  .transform((value, context) => {
    const match = /^(\[[0-9A-Fa-f:./]+\]|[^:\s]+):([0-9]{1,5})$/u.exec(value);
    const [, address = '', portValue = ''] = match ?? [];
    const cidr = address.replaceAll(/^\[|\]$/gu, '');
    const port = Number(portValue);
    if (!match || invalidEgressEntry(cidr, port)) {
      context.addIssue({
        code: 'custom',
        message:
          'CONTROLLER_KUBE_API_EGRESS entries must pair a CIDR with a TCP port, for example 172.18.0.0/16:6443.',
      });
      return z.NEVER;
    }
    return { cidr, port };
  });
export const controllerFactSchema = z.record(z.string(), z.unknown());
export const controllerNoStartCleanupSchema = controllerNoStartProofSchema
  .pick({ workspace_absent: true })
  .strip();
export const executionControllerConfigSchema = z
  .object({
    CONTROLLER_DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/u }),
    CONTROLLER_DATABASE_CA_PATH: absolute.default('/var/lib/malm-controller/postgres-ca.crt'),
    CONNECTION_KEYS_FILE: z.string().min(1).optional(),
    CONTROLLER_ID: z.uuid(),
    CONTROLLER_METRICS_PORT: z.coerce.number().int().min(1024).max(65535).default(3115),
    CONTROLLER_TRIALS_PER_RUNTIME: z.coerce.number().int().min(1).default(1),
    CONTROLLER_ADMISSION_ENABLED: z.enum(['0', '1']).default('1'),
    CONTROLLER_TRIAL_STAGING_CLEANUP: z.enum(['0', '1']).default('0'),
    CONTROLLER_STATE_DIRECTORY: absolute,
    CONTROLLER_RUNTIME_DIRECTORY: absolute,
    CONTROLLER_RUNTIME_SHA256: sha256Schema,
    CONTROLLER_COMPUTE_IMAGE: z
      .string()
      .max(1024)
      .regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/u),
    CONTROLLER_PYTHON: absolute,
    CONTROLLER_KUBECTL: absolute.default('/usr/local/bin/kubectl'),
    CONTROLLER_COMPUTE_POOL: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,63}$/u)
      .default('trials'),
    CONTROLLER_KUBECONFIG: absolute.optional(),
    CONTROLLER_KUBE_API_EGRESS: jsonEnv(
      z.array(controllerKubeApiEgressEntrySchema).max(16).default([]),
    ),
    CONTROLLER_CHILD_KUBECONFIG: absolute.optional(),
    CONTROLLER_CHILD_TOKEN_FILE: absolute.optional(),
    CONTROLLER_CHILD_HOME: absolute,
    CONTROLLER_REHEARSAL: z.enum(['0', '1']).default('0'),
    CONTROLLER_REHEARSAL_INPUTS: absolute.optional(),
    /** Explicit local install (`malm server up`): real trials without Cloud dependencies. */
    CONTROLLER_LOCAL_INSTALL: z.enum(['0', '1']).default('0'),
    CONTROLLER_TRIAL_APPARMOR: z.enum(['required', 'local-unavailable']).default('required'),
    CONTROLLER_NAMESPACE: z
      .string()
      .regex(/^malm-[a-z0-9-]{1,40}$/u)
      .default('malm-trials'),
    CONTROLLER_PREPARATION_NAMESPACE: z
      .string()
      .regex(/^malm-[a-z0-9-]{1,40}$/u)
      .optional(),
    CONTROLLER_PREPARATION_COORDINATOR: z
      .string()
      .regex(/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u)
      .max(63)
      .default('malm-preparation-coordinator'),
    /**
     * The per-preparation BuildKit namespace, ServiceAccount and image.
     * The chart renders them only with `preparation.pods.enabled`, so the
     * namespace and image stay unset until that install enables them.
     */
    CONTROLLER_PREPARATION_BUILDER_NAMESPACE: z
      .string()
      .regex(/^malm-[a-z0-9-]{1,40}$/u)
      .optional(),
    CONTROLLER_PREPARATION_BUILDER: z
      .string()
      .regex(/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u)
      .max(63)
      .default('malm-preparation-builder'),
    CONTROLLER_PREPARATION_BUILDER_IMAGE: z
      .string()
      .max(1024)
      .regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/u)
      .optional(),
    CONTROLLER_MODEL_BASE_URL: z
      .url()
      .refine((value) => {
        const url = new URL(value);
        const [a, b] = url.hostname.split('.').map(Number);
        return (
          url.protocol === 'https:' &&
          value === url.origin &&
          z.ipv4().safeParse(url.hostname).success &&
          Number(url.port) >= 1024 &&
          privateIpv4(a, b)
        );
      })
      .optional(),
    CONTROLLER_MODEL_CA_FILE: absolute.optional(),
    /**
     * The chart-managed model gateway's namespace. The controller names the
     * gateway pods' namespace in the per-trial egress policy because a Service
     * ClusterIP never matches after DNAT.
     */
    CONTROLLER_MODEL_GATEWAY_NAMESPACE: z
      .string()
      .regex(/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u)
      .max(63)
      .optional(),
    CONTROLLER_PROTECTED_ADDRESSES: jsonEnv(
      z
        .array(z.union([z.ipv4(), z.ipv6()]))
        .max(32)
        .default([]),
    ),
    CONTROLLER_REGISTRY_ENDPOINT: z
      .url()
      .refine((value) => {
        const url = new URL(value);
        return (
          url.protocol === 'https:' &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          ['/', ''].includes(url.pathname)
        );
      })
      .optional(),
    CONTROLLER_REGISTRY_CA_FILE: absolute.optional(),
    CONTROLLER_REGISTRY_CERT_FILE: absolute.optional(),
    CONTROLLER_REGISTRY_KEY_FILE: absolute.optional(),
    CONTROLLER_REHEARSAL_MODEL_URL: z
      .url()
      .refine((value) => {
        const url = new URL(value);
        return (
          url.protocol === 'http:' &&
          z.ipv4().safeParse(url.hostname).success &&
          url.hostname.startsWith('10.68.') &&
          url.port === '8080' &&
          noCredentialsQueryOrHash(url) &&
          url.pathname === '/'
        );
      })
      .optional(),
    CONTROLLER_REHEARSAL_MODEL_KEY: z.string().min(20).max(200).optional(),
    CONTROLLER_REVIEWER_IMAGE: z
      .string()
      .max(512)
      .regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/u)
      .optional(),
    /** Local-only: mount a CLI-owned Claude plan Secret into each plan trial pod. */
    LOCAL_PLAN_SECRETS: z.enum(['0', '1']).default('0'),
  })
  .extend(
    apiConfigShape.pick({
      S3_ENDPOINT: true,
      S3_REGION: true,
      S3_ACCESS_KEY_ID: true,
      S3_SECRET_ACCESS_KEY: true,
      S3_BUCKET: true,
    }).shape,
  )
  .superRefine((config, context) => {
    for (const check of executionControllerConfigChecks) {
      check(config, context);
    }
  });
export type ExecutionControllerConfig = z.infer<typeof executionControllerConfigSchema>;

/** The namespace trial and reviewer pods run in. */
export const computeNamespace = (config: ExecutionControllerConfig) =>
  config.CONTROLLER_REHEARSAL === '1' ? 'malm-rehearsal' : config.CONTROLLER_NAMESPACE;

/** A rehearsal without a real model endpoint serves models from its fixture. */
export const rehearsalModelFixture = (config: ExecutionControllerConfig) =>
  config.CONTROLLER_REHEARSAL === '1' && !config.CONTROLLER_MODEL_BASE_URL;

export const controllerStateOwnerSchema = z
  .object({
    protocol: z.literal('malm_controller_state_v1'),
    controller_id: z.uuid(),
  })
  .strict();
export const controllerLaunchFactSchema = z
  .object({
    scope: controllerScopeSchema,
    intent: trialLaunchIntentSchema,
    operation: kubernetesControlRequestSchema,
  })
  .strict();
export const controllerRequestedFactSchema = z
  .object({
    scope: controllerScopeSchema,
    unit: z.string().regex(/^malm-kube-[a-f0-9]{32}$/u),
    artifact_sha256: sha256Schema,
    runtime_directory: absolute,
    runtime_group: controllerRuntimeGroupSchema.optional(),
    compute_name: z
      .string()
      .regex(/^runtime-[a-f0-9]{32}$/u)
      .optional(),
    placement_protocol: z.literal('journal_before_create_v1').optional(),
  })
  .strict();

export const controllerPlacementRequestedSchema = controllerLaunchFactSchema.pick({
  scope: true,
  intent: true,
});
