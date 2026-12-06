import { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { assignedExecutionSchema } from './assignment.schema.ts';
import { kubernetesEnvironmentSchema } from './environment.schema.ts';
import { sha256Schema } from '../inputs.schema.ts';
import {
  controllerScopeSchema,
  trialLaunchIntentSchema,
  trialPodIdentitySchema,
} from './ownership.schema.ts';
import { controllerFailureCauseSchema } from './failure.schema.ts';

export const controllerRuntimeGroupSchema = z
  .array(controllerScopeSchema)
  .min(2)
  .refine(
    ([first, ...rest]) =>
      Boolean(first) &&
      rest.every(
        (scope) =>
          scope.org_id === first?.org_id &&
          scope.execution_id === first.execution_id &&
          scope.request_id === first.request_id &&
          scope.controller_id === first.controller_id,
      ) &&
      new Set([first, ...rest].map((scope) => scope?.trial_id)).size === rest.length + 1,
    'Runtime members must be distinct trials from one owned execution request.',
  );

export const controllerRuntimeGroupId = (members: z.infer<typeof controllerRuntimeGroupSchema>) =>
  canonicalJson(
    toJsonValue([...members].sort((left, right) => left.trial_id.localeCompare(right.trial_id))),
  ).hash.slice(0, 32);

export const controllerComputeWorkspace = '/var/lib/malm-runtime';

export const controllerComputeTokenPath = '/var/run/secrets/kubernetes.io/serviceaccount/token';

export const controllerComputePlacementSchema = z
  .object({
    pod_uid: z.uuid(),
    claim_uid: z.uuid(),
    volume_uid: z.uuid(),
    volume_name: z.string().min(1).max(253),
    node_name: z.string().min(1).max(253),
    node_uid: z.uuid(),
    pod_pids_limit: z.literal(64).optional(),
    artifact_sha256: sha256Schema,
  })
  .strict();
export type ControllerComputePlacement = z.infer<typeof controllerComputePlacementSchema>;

export const controllerRuntimeInvocationSchema = z
  .object({
    protocol: z.literal('controller_kubernetes_v1'),
    assignment: assignedExecutionSchema,
    scope: controllerScopeSchema,
    runtime_group: controllerRuntimeGroupSchema.optional(),
    socket_path: z.string().startsWith('/').max(100).optional(),
    compute: controllerComputePlacementSchema.optional(),
  })
  .strict();
export const controllerTrialStartSchema = z
  .object({
    protocol: z.literal('controller_kubernetes_v1'),
    request_id: z.uuid(),
    event: z.literal('trial_start'),
    trial_id: controllerScopeSchema.shape.trial_id,
    attempt: controllerScopeSchema.shape.attempt,
    harbor_trial_id: z.uuid(),
    harbor_directory: z.string().startsWith('/').max(4096),
  })
  .strict();
export const controllerPlacementSchema = z
  .object({
    scope: controllerScopeSchema,
    intent: trialLaunchIntentSchema,
    identity: z
      .object({
        ...trialPodIdentitySchema.shape,
        node_name: z.string().min(1).max(253),
        node_uid: z.string().min(1).max(128),
        volume_uid: z.string().min(1).max(128),
      })
      .strict(),
  })
  .strict();
export type ControllerPlacement = z.infer<typeof controllerPlacementSchema>;

export const controllerReviewerPlacementSchema = controllerPlacementSchema
  .extend({
    context_id: z.uuid(),
    environment: kubernetesEnvironmentSchema,
  })
  .strict()
  .refine(
    (value) =>
      value.environment.purpose === 'reviewer' &&
      value.environment.controller_managed === true &&
      value.intent.pod_name === 'trial-' + value.context_id.replaceAll('-', '') &&
      value.identity.name === value.intent.pod_name &&
      value.identity.namespace === value.environment.namespace &&
      value.intent.namespace === value.environment.namespace &&
      value.intent.image === value.environment.image,
    'Reviewer placement must preserve its exact granted context and image.',
  );

const replySchema = z
  .object({ protocol: z.literal('controller_kubernetes_v1'), request_id: z.uuid() })
  .strict();
const grantedReplySchema = replySchema
  .extend({ status: z.literal('granted'), placement: controllerPlacementSchema })
  .strict();
const deniedReplySchema = replySchema
  .extend({
    status: z.literal('denied'),
    reason: z.enum(['cancelled', 'unavailable', 'uncertain']),
  })
  .strict();
const recordedReplySchema = replySchema.extend({ status: z.literal('recorded') }).strict();
export const controllerRuntimeReplySchema = z.discriminatedUnion('status', [
  grantedReplySchema,
  deniedReplySchema,
  recordedReplySchema,
]);

export const kubernetesControlRequestSchema = z
  .object({
    protocol: z.literal('controller_kubernetes_v1'),
    operation: z.enum([
      'plan',
      'place',
      'observe',
      'stop',
      'release',
      'discard-unstarted',
      'capture-reviewer',
      'confirm-absent',
    ]),
    directory: z.string().startsWith('/').max(4096),
    context_id: z.uuid(),
    environment: kubernetesEnvironmentSchema,
    scope: controllerScopeSchema,
    intent_id: z.uuid(),
    identity: trialPodIdentitySchema.optional(),
    acknowledgement_sha256: sha256Schema.optional(),
  })
  .strict();
export type KubernetesControlRequest = z.infer<typeof kubernetesControlRequestSchema>;

export const kubernetesPodPlanSchema = z
  .object({
    pod: z.json(),
    disk_mib: z.number().int().min(64).max(16384),
    egress: kubernetesEnvironmentSchema.shape.egress.unwrap(),
    allow_fixture: z.boolean(),
    model_gateway: kubernetesEnvironmentSchema.shape.model_gateway,
  })
  .strict();
const absentObservationSchema = z.object({ state: z.literal('absent') }).strict();
const presentObservationSchema = z
  .object({
    state: z.enum(['pending', 'ready']),
    identity: trialPodIdentitySchema,
    phase: z.enum(['Pending', 'Running', 'Failed', 'Succeeded', 'Unknown']),
    image_ids: z.array(z.string().nullable()).max(1),
  })
  .strict();
export const kubernetesObservationSchema = z.discriminatedUnion('state', [
  absentObservationSchema,
  presentObservationSchema,
]);
export const kubernetesStopProofSchema = z
  .object({
    identity: trialPodIdentitySchema,
    node_runtime_absent: z.literal(true),
    observed_at: z.iso.datetime(),
  })
  .strict();
/** The read-only answer to `confirm-absent`; no reviewer object remains in the cluster. */
export const kubernetesAbsenceConfirmationSchema = z
  .object({ state: z.literal('absent'), workspace_absent: z.literal(true) })
  .strict();

export const kubernetesReleaseProofSchema = z
  .object({
    identity: trialPodIdentitySchema,
    acknowledgement_sha256: sha256Schema,
    workspace_absent: z.literal(true),
    observed_at: z.iso.datetime(),
  })
  .strict();
/** A requested-but-never-launched reviewer proven absent, so it has no pod identity. */
export const kubernetesAbsenceProofSchema = z
  .object({
    placement: z.literal('absent'),
    identity: trialPodIdentitySchema.nullable(),
    workspace_absent: z.literal(true),
    observed_at: z.iso.datetime(),
  })
  .strict();

export const controllerRuntimeResultSchema = z
  .object({
    execution_id: controllerScopeSchema.shape.execution_id,
    status: z.enum(['completed', 'failed', 'cancelled']),
    resources: z
      .object({
        memory_max: z.string(),
        swap_max: z.string(),
        pids_max: z.string(),
        cpu_max: z.string(),
        memory_peak: z.string(),
      })
      .strict(),
  })
  .strict();
export type ControllerRuntimeResult = z.infer<typeof controllerRuntimeResultSchema>;

export const controllerTrialCompletedSchema = controllerTrialStartSchema
  .omit({ harbor_directory: true })
  .extend({
    event: z.literal('trial_completed'),
    resources: controllerRuntimeResultSchema.shape.resources,
  })
  .strict();
export const controllerAgentActivitySchema = z
  .object({
    harbor_trial_id: z.uuid(),
    phase: z.enum(['task', 'debrief']),
    active: z.boolean(),
  })
  .strict();
export type ControllerAgentActivity = z.infer<typeof controllerAgentActivitySchema>;

export const controllerRuntimeRequestSchema = z.discriminatedUnion('event', [
  controllerTrialStartSchema,
  controllerTrialCompletedSchema,
]);
export type ControllerRuntimeRequest = z.infer<typeof controllerRuntimeRequestSchema>;
export type ControllerRuntimeReply = z.infer<typeof controllerRuntimeReplySchema>;

export const controllerRuntimeGroupResultSchema = controllerRuntimeResultSchema
  .extend({
    attempts: z.array(
      controllerRuntimeResultSchema.pick({ status: true }).extend({
        trial_id: controllerScopeSchema.shape.trial_id,
        attempt: controllerScopeSchema.shape.attempt,
      }),
    ),
  })
  .strict();

export const controllerSystemdHostSchema = z
  .object({
    unit: z.string().regex(/^malm-kube-[a-f0-9]{32}$/u),
    group: z.string().startsWith('/system.slice/malm-kube-'),
    cgroup_absent: z.boolean(),
    descendants_absent: z.literal(true),
    boot_id: z.uuid(),
    observed_at: z.iso.datetime(),
  })
  .strict();

/** An in-cluster controller has no host systemd unit; the recorded unit alone proves absence. */
export const controllerInClusterHostSchema = z
  .object({
    unit: z.string().regex(/^malm-kube-[a-f0-9]{32}$/u),
    runner: z.literal('in_cluster'),
    observed_at: z.iso.datetime(),
  })
  .strict();

/** A child pod's stop proof: no kubelet runtime and no API pod remain. */
export const controllerChildPodIdentitySchema = z
  .object({
    namespace: trialLaunchIntentSchema.shape.namespace,
    name: z.string().regex(/^child-[a-f0-9]{32}$/u),
    uid: z.string().min(1).max(128),
    node_name: z.string().min(1).max(253),
    node_uid: z.string().min(1).max(128),
    policy_uid: z.uuid(),
    pod_pids_limit: z.union([z.literal(128), z.literal(192)]),
  })
  .strict();

/** The unit names the pod runner can host: general children and the inspector. */
export const controllerChildUnitSchema = z
  .string()
  .regex(/^malm-(?:report|saved-grade|analysis|observe)-[a-f0-9]{32}(?:-[a-f0-9]{32})?$/u);

/**
 * Pod-mode host proof. `pods` is empty only after every recorded child pod is
 * observed absent; a named pod carries its stop, policy and pids evidence.
 */
export const controllerChildPodHostSchema = z
  .object({
    kind: z.literal('pod'),
    protocol: z.literal('controller_child_pod_v1'),
    unit: controllerChildUnitSchema,
    pods: z.array(controllerChildPodIdentitySchema).max(128),
    node_runtime_absent: z.literal(true),
    workspace_absent: z.literal(true),
    observed_at: z.iso.datetime(),
  })
  .strict();

/**
 * Pod-mode preparation stop proof: the coordinator pod was deleted by its
 * recorded UID and observed absent. No systemd unit or per-pod policy exists.
 */
export const controllerPreparationPodHostSchema = z
  .object({
    kind: z.literal('pod'),
    protocol: z.literal('controller_preparation_pod_v1'),
    unit: z.string().regex(/^malm-preparation-[a-f0-9]{32}$/u),
    namespace: trialLaunchIntentSchema.shape.namespace,
    name: z.string().regex(/^preparation-[a-f0-9]{32}$/u),
    uid: z.string().min(1).max(128),
    pod_absent: z.literal(true),
    /** The UID now holding the name, after the recorded UID was proven gone. */
    replacement_uid: z.string().min(1).max(128).optional(),
    observed_at: z.iso.datetime(),
  })
  .strict();

/**
 * A no-start proof has no create UID to record: it proves that the deterministic
 * preparation pod name is absent. The full host schema is used once a pod was created.
 */
export const controllerPreparationPodAbsentHostSchema = controllerPreparationPodHostSchema
  .omit({ uid: true })
  .strict();

export const controllerNoStartProofSchema = z
  .object({
    protocol: z.literal('controller_no_start_v1'),
    scope: controllerScopeSchema,
    runtime_group: controllerRuntimeGroupSchema.optional(),
    workspace_absent: z.literal(true),
    placement: z.enum(['not_requested', 'removed']),
    host: z.union([controllerSystemdHostSchema, controllerInClusterHostSchema]),
    /** The launch failure that ended this attempt; absent on an unrecorded release. */
    cause: controllerFailureCauseSchema.optional(),
    observed_at: z.iso.datetime(),
  })
  .strict();
