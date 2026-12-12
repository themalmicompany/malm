import { z } from 'zod';
import {
  controllerComputePlacementSchema,
  controllerFailureCauseSchema,
  controllerRuntimeGroupSchema,
  controllerScopeSchema,
  kubernetesReleaseProofSchema,
  kubernetesStopProofSchema,
  kubernetesLaunchIntentSchema,
} from '@malm/eval-contracts';

const metadata = z.object({ name: z.string(), uid: z.uuid() });
export const ownedComputeResourceSchema = z.object({
  metadata: metadata.extend({
    namespace: z.string().optional(),
    labels: z.object({ 'malm.io/runtime-intent': z.uuid() }),
    annotations: z.object({ 'malm.io/runtime-create': z.uuid().optional() }).optional(),
    deletionTimestamp: z.string().optional(),
  }),
});
export const computeResourceRequestSchema = z.object({
  metadata: ownedComputeResourceSchema.shape.metadata.omit({ uid: true, deletionTimestamp: true }),
});

export const computeCreatedResourceSchema = z
  .object({
    name: z.string(),
    namespace: z.string().optional(),
    intent_id: z.uuid(),
    uid: z.uuid(),
  })
  .strict();

export const computeAllocationSchema = z
  .object({
    name: z.string().regex(/^runtime-[a-f0-9]{32}$/u),
    namespace: kubernetesLaunchIntentSchema.shape.namespace,
    image: kubernetesLaunchIntentSchema.shape.image,
    intent_id: z.uuid(),
    placement: controllerComputePlacementSchema,
  })
  .strict();
export type ComputeAllocation = z.infer<typeof computeAllocationSchema>;

export const computePlacementIntentSchema = computeAllocationSchema
  .omit({ placement: true })
  .extend({
    scope: controllerScopeSchema,
    runtime_group: controllerRuntimeGroupSchema.optional(),
    disk_mib: z.number().int().positive(),
    artifact_sha256: kubernetesLaunchIntentSchema.shape.artifact_sha256,
  })
  .strict();

export const podSchema = ownedComputeResourceSchema.extend({
  spec: z.object({
    nodeName: z.string(),
    automountServiceAccountToken: z.literal(false),
    serviceAccountName: z.string(),
    containers: z.tuple([
      z.object({
        name: z.literal('runtime'),
        image: kubernetesLaunchIntentSchema.shape.image,
        volumeMounts: z.array(z.object({ name: z.string(), mountPath: z.string() })),
      }),
    ]),
    volumes: z.array(
      z.object({
        name: z.string(),
        persistentVolumeClaim: z.object({ claimName: z.string() }).optional(),
      }),
    ),
  }),
  status: z.object({
    containerStatuses: z.tuple([
      z.object({ name: z.literal('runtime'), ready: z.literal(true), restartCount: z.literal(0) }),
    ]),
  }),
});
export const claimSchema = ownedComputeResourceSchema.extend({
  spec: z.object({
    storageClassName: z.literal('malm-trial-disk'),
    volumeName: z.string().min(1),
  }),
  status: z.object({ phase: z.literal('Bound') }),
});
export const volumeSchema = z.object({
  metadata,
  spec: z.object({
    storageClassName: z.literal('malm-trial-disk'),
    persistentVolumeReclaimPolicy: z.literal('Retain'),
    claimRef: metadata.extend({ namespace: z.string() }),
  }),
});
export const nodeSchema = z.object({
  metadata,
  status: z.object({ conditions: z.array(z.object({ type: z.string(), status: z.string() })) }),
});
export const readyNode = (node: z.infer<typeof nodeSchema>, name: string) =>
  node.metadata.name === name &&
  node.status.conditions.some((value) => value.type === 'Ready' && value.status === 'True');

export const apiServiceSchema = z.object({
  spec: z.object({
    clusterIP: z.ipv4(),
    ports: z.array(z.object({ name: z.string(), port: z.number().int().min(1).max(65535) })),
  }),
});

export const apiSlicesSchema = z.object({
  items: z.array(
    z.object({
      ports: z.array(z.object({ name: z.string(), port: z.number().int().min(1).max(65535) })),
      endpoints: z.array(
        z.object({
          addresses: z.array(z.ipv4()),
          conditions: z.object({ ready: z.boolean() }),
        }),
      ),
    }),
  ),
});

export const computeRuntimeIdentitySchema = z
  .object({
    namespace: kubernetesLaunchIntentSchema.shape.namespace,
    name: z.string().regex(/^(?:runtime|capture)-[a-f0-9]{32}$/u),
    uid: z.uuid(),
    disk_uid: z.uuid(),
    volume_uid: z.uuid(),
    volume_name: z.string().min(1).max(253),
    node_name: z.string().min(1).max(253),
    node_uid: z.uuid(),
  })
  .strict();

const computeControl = z.object({
  protocol: z.literal('controller_compute_v1'),
  kubeconfig: z.string().startsWith('/'),
  identity: computeRuntimeIdentitySchema,
});
const computeStopRequestSchema = computeControl.extend({ operation: z.literal('stop') }).strict();
const computeReleaseRequestSchema = computeControl
  .extend({
    operation: z.literal('release'),
    acknowledgement_sha256: kubernetesLaunchIntentSchema.shape.artifact_sha256,
  })
  .strict();
export const computeControlSchema = z.discriminatedUnion('operation', [
  computeStopRequestSchema,
  computeReleaseRequestSchema,
]);
export type ComputeControlRequest = z.infer<typeof computeControlSchema>;

export const computeStopProofSchema = kubernetesStopProofSchema.extend({
  identity: computeRuntimeIdentitySchema,
});
export const computeReleaseProofSchema = kubernetesReleaseProofSchema.extend({
  identity: computeRuntimeIdentitySchema,
});

export const computeCaptureExecSchema = z
  .object({
    exec_id: z.uuid(),
    scope: controllerScopeSchema,
    uid: z.uuid(),
    placement: controllerComputePlacementSchema,
    artifact_sha256: kubernetesLaunchIntentSchema.shape.artifact_sha256,
  })
  .strict();

export const computeNoStartReadySchema = z
  .object({
    scope: controllerScopeSchema,
    compute_name: computeAllocationSchema.shape.name,
    placement: z.enum(['not_requested', 'removed']),
  })
  .strict();

/** A started member whose capture ended failed; its evidence is lost, so its share of the group is free. */
export const computeCaptureFailedSchema = z
  .object({
    scope: controllerScopeSchema,
    compute_name: computeAllocationSchema.shape.name,
    cause: controllerFailureCauseSchema,
  })
  .strict();
