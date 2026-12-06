import { z } from 'zod';
import { apiConfigSchema } from '../../../config.schema.ts';
import { jsonEnv } from '../../../env.schema.ts';
import {
  sha256Schema,
  controllerScopeSchema,
  trialLaunchIntentSchema,
  kubernetesControlRequestSchema,
  controllerNoStartProofSchema,
  controllerRuntimeGroupSchema,
} from '@malm/eval-contracts';

const absolute = z
  .string()
  .startsWith('/')
  .max(4096)
  .regex(/^\/[A-Za-z0-9/_.-]+$/u);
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
    const cidr = address.replace(/^\[|\]$/gu, '');
    const port = Number(portValue);
    const family = cidr.includes(':') ? z.cidrv6() : z.cidrv4();
    if (
      !match ||
      !family.safeParse(cidr).success ||
      !Number.isSafeInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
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
          (a === 10 ||
            (a === 172 && b !== undefined && b >= 16 && b <= 31) ||
            (a === 192 && b === 168))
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
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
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
    apiConfigSchema.pick({
      S3_ENDPOINT: true,
      S3_REGION: true,
      S3_ACCESS_KEY_ID: true,
      S3_SECRET_ACCESS_KEY: true,
      S3_BUCKET: true,
    }).shape,
  )
  .superRefine((config, context) => {
    const rehearsal = config.CONTROLLER_REHEARSAL === '1';
    const localInstall = config.CONTROLLER_LOCAL_INSTALL === '1';
    if (localInstall && rehearsal) {
      context.addIssue({
        code: 'custom',
        path: ['CONTROLLER_LOCAL_INSTALL'],
        message:
          'CONTROLLER_LOCAL_INSTALL=1 and CONTROLLER_REHEARSAL=1 are different install modes; set only one.',
      });
    }
    if (localInstall && config.CONTROLLER_KUBECONFIG) {
      context.addIssue({
        code: 'custom',
        path: ['CONTROLLER_LOCAL_INSTALL'],
        message:
          'CONTROLLER_LOCAL_INSTALL=1 is refused with CONTROLLER_KUBECONFIG; a local install runs its controller in the cluster with its service account, not as a host controller.',
      });
    }
    if (!config.CONTROLLER_KUBE_API_EGRESS.length) {
      context.addIssue({
        code: 'custom',
        path: ['CONTROLLER_KUBE_API_EGRESS'],
        message:
          'Pod child execution requires CONTROLLER_KUBE_API_EGRESS for its online kinds, as a CIDR and TCP port list (172.18.0.0/16:6443 on k3d).',
      });
    }
    if (config.CONTROLLER_TRIAL_APPARMOR === 'local-unavailable' && !rehearsal && !localInstall) {
      context.addIssue({
        code: 'custom',
        path: ['CONTROLLER_TRIAL_APPARMOR'],
        message:
          'CONTROLLER_TRIAL_APPARMOR=local-unavailable requires CONTROLLER_REHEARSAL=1 or CONTROLLER_LOCAL_INSTALL=1; every other install must use required.',
      });
    }
    const registryHost = config.CONTROLLER_REGISTRY_ENDPOINT
      ? URL.parse(config.CONTROLLER_REGISTRY_ENDPOINT)?.host
      : undefined;
    if (
      config.CONTROLLER_COMPUTE_IMAGE &&
      !rehearsal &&
      (!registryHost ||
        !config.CONTROLLER_COMPUTE_IMAGE.startsWith(`${registryHost}/malm/eval/compute@sha256:`))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['CONTROLLER_COMPUTE_IMAGE'],
        message:
          'Outside rehearsal, CONTROLLER_COMPUTE_IMAGE must be the sealed compute image by digest from CONTROLLER_REGISTRY_ENDPOINT (<registry host>/malm/eval/compute@sha256:…).',
      });
    }
    if (Boolean(config.CONTROLLER_MODEL_BASE_URL) !== Boolean(config.CONTROLLER_MODEL_CA_FILE)) {
      context.addIssue({
        code: 'custom',
        message:
          'Private model access requires its complete HTTPS origin and public trust certificate.',
      });
    }
    if (config.CONTROLLER_MODEL_GATEWAY_NAMESPACE && !config.CONTROLLER_MODEL_BASE_URL) {
      context.addIssue({
        code: 'custom',
        path: ['CONTROLLER_MODEL_GATEWAY_NAMESPACE'],
        message:
          'CONTROLLER_MODEL_GATEWAY_NAMESPACE requires CONTROLLER_MODEL_BASE_URL for the gateway origin.',
      });
    }
    if (rehearsal) {
      if (
        !config.CONTROLLER_REHEARSAL_INPUTS ||
        (!config.CONTROLLER_MODEL_BASE_URL &&
          (!config.CONTROLLER_REHEARSAL_MODEL_URL || !config.CONTROLLER_REHEARSAL_MODEL_KEY))
      ) {
        context.addIssue({
          code: 'custom',
          message:
            'Use the complete isolated rehearsal configuration or the private TLS model gateway and a production trial namespace.',
        });
      }
    } else if (
      !config.CONTROLLER_PROTECTED_ADDRESSES.length ||
      !config.CONTROLLER_MODEL_BASE_URL ||
      !config.CONTROLLER_MODEL_CA_FILE ||
      config.CONTROLLER_NAMESPACE === 'malm-rehearsal'
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'A local install requires the private TLS model gateway (CONTROLLER_MODEL_BASE_URL and CONTROLLER_MODEL_CA_FILE), CONTROLLER_PROTECTED_ADDRESSES and a trial namespace other than malm-rehearsal.',
      });
    }
    if (
      Buffer.byteLength(
        config.CONTROLLER_STATE_DIRECTORY + '/sockets/' + '0'.repeat(24) + '.sock',
      ) > 100
    ) {
      context.addIssue({
        code: 'custom',
        path: ['CONTROLLER_STATE_DIRECTORY'],
        message:
          'CONTROLLER_STATE_DIRECTORY exceeds the 100-byte runtime Unix socket path bound; mount state at a shorter path.',
      });
    }
    if (!config.CONTROLLER_CHILD_KUBECONFIG && !config.CONTROLLER_CHILD_TOKEN_FILE) {
      context.addIssue({
        code: 'custom',
        path: ['CONTROLLER_CHILD_KUBECONFIG'],
        message:
          'Set CONTROLLER_CHILD_KUBECONFIG on a host or CONTROLLER_CHILD_TOKEN_FILE for a pod-scoped child kubeconfig.',
      });
    }
    const registry = [
      config.CONTROLLER_REGISTRY_ENDPOINT,
      config.CONTROLLER_REGISTRY_CA_FILE,
      config.CONTROLLER_REGISTRY_CERT_FILE,
      config.CONTROLLER_REGISTRY_KEY_FILE,
    ];
    if (
      (registry.some(Boolean) && !registry.every(Boolean)) ||
      (config.CONTROLLER_ADMISSION_ENABLED === '1' && !registry.every(Boolean))
    ) {
      context.addIssue({
        code: 'custom',
        message: 'New admissions require the complete private registry configuration.',
      });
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
