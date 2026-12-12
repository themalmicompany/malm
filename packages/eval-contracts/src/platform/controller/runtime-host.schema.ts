import { z } from 'zod';
import { kubernetesLaunchIntentSchema } from './kubernetes-pod.schema.ts';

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
    namespace: kubernetesLaunchIntentSchema.shape.namespace,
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
    namespace: kubernetesLaunchIntentSchema.shape.namespace,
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
