import { z } from 'zod';
import { sha256Schema } from '../inputs.schema.ts';

/** The Kubernetes helper's and trial runtime's launch intent; stored records hold a sandbox intent. */
export const kubernetesLaunchIntentSchema = z
  .object({
    protocol: z.literal('kubernetes_attempt_v1'),
    intent_id: z.uuid(),
    pod_name: z.string().regex(/^trial-[a-f0-9]{32}$/),
    namespace: z.string().regex(/^malm-[a-z0-9-]{1,40}$/),
    image: z
      .string()
      .max(1024)
      .regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/),
    artifact_sha256: sha256Schema,
    pod_spec_sha256: sha256Schema,
    created_at: z.iso.datetime(),
  })
  .strict();
export type KubernetesLaunchIntent = z.infer<typeof kubernetesLaunchIntentSchema>;

/** A trial or reviewer pod as the Kubernetes helper reports it. */
export const kubernetesPodIdentitySchema = z
  .object({
    namespace: kubernetesLaunchIntentSchema.shape.namespace,
    name: kubernetesLaunchIntentSchema.shape.pod_name,
    uid: z.string().min(1).max(128),
    disk_uid: z.string().min(1).max(128),
    volume_uid: z.string().min(1).max(128).optional(),
    volume_name: z.string().min(1).max(253).optional(),
    node_name: z.string().min(1).max(253).optional(),
    node_uid: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine(
    (identity) => Boolean(identity.node_name) === Boolean(identity.node_uid),
    'A recorded node binding requires both its name and UID.',
  );
export type KubernetesPodIdentity = z.infer<typeof kubernetesPodIdentitySchema>;
