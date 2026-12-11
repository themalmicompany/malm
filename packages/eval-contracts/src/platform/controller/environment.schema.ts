import { z } from 'zod';
import { taskEnforcementSchema } from '../task-admission/resources/profile.schema.ts';
const text = z.string().min(1);
const privateAddress = z.ipv4().refine((value) => {
  const [a, b] = value.split('.').map(Number);
  return (
    a === 10 || (a === 172 && b !== undefined && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
});
/** A DNS name the pod may pin to its controller-resolved egress address. */
export const egressHostname = z
  .string()
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u)
  .refine((value) => !z.ipv4().safeParse(value).success);
/** The chart's `app.kubernetes.io/component` label on the model gateway pods. */
export const modelGatewayComponent = 'model-gateway';
export const kubernetesReviewerResources = Object.freeze({
  cpu_millis: 2000,
  cpu_request_millis: 1000,
  memory_mib: 2048,
  pids: 64,
});
const reviewerResourcesSchema = z
  .object({
    cpu_millis: z.literal(2000),
    cpu_request_millis: z.literal(1000),
    memory_mib: z.literal(2048),
    pids: z.literal(64),
  })
  .strict();

const kubernetesEnvironmentObject = z
  .object({
    kubeconfig: text,
    namespace: z.string().regex(/^malm-[a-z0-9-]{1,40}$/u),
    node_name: text.optional(),
    image: z.string().regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/u),
    disk_mib: z.number().int().min(64).max(16384).optional(),
    resources: z.union([taskEnforcementSchema.shape.main, reviewerResourcesSchema]).optional(),
    purpose: z.literal('reviewer').optional(),
    egress: z
      .array(
        z
          .object({
            address: z.ipv4(),
            port: z.number().int().min(1).max(65535),
            hosts: z.array(egressHostname).min(1).max(8).optional(),
          })
          .strict(),
      )
      .max(32)
      .optional(),
    allow_fixture: z.boolean().optional(),
    /** Absent means public; sealed keeps only the gateway, DNS and MCP host. */
    network: z.enum(['public', 'sealed']).optional(),
    /** AppArmor enforcement for pod builders; absent means the enforced profile. */
    apparmor: z.enum(['required', 'local-unavailable']).default('required'),
    candidate_env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u)).optional(),
    stdio_probe: z
      .object({ command: text, args: z.array(z.string()) })
      .strict()
      .optional(),
    controller_managed: z.boolean().optional(),
    /**
     * A plan Secret mounted in the trial pod. The Secret name comes from
     * `analysis_id` for an analyst's own copy, else from `execution_id`; the
     * credential never enters this object. `plans` names the plans it carries
     * (a pod mounts only its own agent's); without it, the Claude plan only.
     */
    plan_auth: z
      .object({
        execution_id: z.uuid(),
        org_id: z.uuid(),
        analysis_id: z.uuid().optional(),
        plans: z
          .array(z.enum(['claude-plan', 'chatgpt-plan']))
          .min(1)
          .optional(),
      })
      .strict()
      .optional(),
    model_gateway: z
      .object({
        address: privateAddress,
        port: z.number().int().min(1024).max(65535),
        /**
         * The gateway's own namespace and component label when it is a
         * chart-managed Service. The per-trial policy selects those pods rather
         * than the Service ClusterIP, which never matches after Service DNAT.
         * The two are always set together.
         */
        namespace: z
          .string()
          .regex(/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u)
          .max(63)
          .optional(),
        component: z.literal(modelGatewayComponent).optional(),
      })
      .strict()
      .optional(),
    model_ca: z
      .string()
      .min(100)
      .max(16384)
      .startsWith('-----BEGIN CERTIFICATE-----')
      .refine(
        (value) =>
          !value.includes('PRIVATE KEY') && value.trimEnd().endsWith('-----END CERTIFICATE-----'),
      )
      .optional(),
  })
  .strict();
type KubernetesEnvironmentFields = z.infer<typeof kubernetesEnvironmentObject>;

const reviewerProfileValid = (value: KubernetesEnvironmentFields) =>
  reviewerResourcesSchema.safeParse(value.resources).success &&
  !value.candidate_env?.length &&
  !value.egress?.length &&
  !value.stdio_probe;

const taskProfileValid = (value: KubernetesEnvironmentFields) =>
  value.resources === undefined ||
  taskEnforcementSchema.shape.main.safeParse(value.resources).success;

const podProfileValid = (value: KubernetesEnvironmentFields) =>
  Boolean(value.model_gateway) === Boolean(value.model_ca) &&
  (value.purpose === 'reviewer' ? reviewerProfileValid(value) : taskProfileValid(value)) &&
  (!value.plan_auth || value.controller_managed === true);

export const kubernetesEnvironmentSchema = kubernetesEnvironmentObject
  .refine(podProfileValid, 'The pod purpose must match its fixed resource and credential profile.')
  .refine(
    (value) =>
      (value.model_gateway?.namespace === undefined) ===
      (value.model_gateway?.component === undefined),
    'A chart-managed model gateway must name its namespace and pod component together.',
  );
export type KubernetesEnvironment = z.infer<typeof kubernetesEnvironmentSchema>;
