import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import {
  analysisCheckpointSchema,
  controllerChildPodIdentitySchema,
  controllerChildUnitSchema,
  kubernetesLaunchIntentSchema,
  checkpointFileSchema,
} from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';

const namespace = kubernetesLaunchIntentSchema.shape.namespace;
const image = kubernetesLaunchIntentSchema.shape.image;

export const childUnitSchema = controllerChildUnitSchema;

export const childName = (unit: string) =>
  'child-' + createHash('sha256').update(childUnitSchema.parse(unit)).digest('hex').slice(0, 32);

export const childJournal = (config: ExecutionControllerConfig, unit: string) =>
  join(config.CONTROLLER_STATE_DIRECTORY, 'children', childUnitSchema.parse(unit));

export const childIntentSchema = z
  .object({
    protocol: z.literal('controller_child_pod_v1'),
    unit: childUnitSchema,
    entry: z.enum([
      'controller-report.js',
      'controller-grade.js',
      'controller-judge.js',
      'controller-analysis-prepare.js',
      'controller-analysis.js',
      'linear-inspector.js',
    ]),
    namespace,
    name: z.string().regex(/^child-[a-f0-9]{32}$/u),
    intent_id: z.uuid(),
    image,
    disk_mib: z.number().int().positive().max(16320),
    artifact_sha256: kubernetesLaunchIntentSchema.shape.artifact_sha256,
    /** Set for offline and inspector children, which Malm's Kubernetes environment places. */
    environment: z
      .object({
        profile: z.enum(['offline', 'inspector']),
        directory: z.string().startsWith('/'),
        address: z.ipv4().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ChildIntent = z.infer<typeof childIntentSchema>;

/** One child pod's exact identity, shared by the control request and host proof. */
export const childRuntimeIdentitySchema = controllerChildPodIdentitySchema;
export type ChildRuntimeIdentity = z.infer<typeof childRuntimeIdentitySchema>;
export const childPidsLimitSchema = z.union([z.literal(128), z.literal(192)]);
export type ChildPidsLimit = z.infer<typeof childPidsLimitSchema>;
export const childNodePidsSchema = z
  .object({
    node_name: z.string().min(1).max(253),
    node_uid: z.string().min(1).max(128),
    pod_pids_limit: childPidsLimitSchema,
  })
  .strict();

/** A retained child is evidence: every later stop or delete site must refuse it. */
export const childRetainedSchema = z
  .object({
    reason: z.string().min(1).max(4096),
    observed_at: z.iso.datetime(),
  })
  .strict();

export const childNodePidsRefusedSchema = z
  .object({
    node_name: z.string().min(1).max(253),
    observed_pod_pids_limit: z.union([z.string(), z.number(), z.null()]),
    observed_at: z.iso.datetime(),
  })
  .strict();

export const childPlacementSchema = childRuntimeIdentitySchema
  .extend({
    intent_id: z.uuid(),
    artifact_sha256: kubernetesLaunchIntentSchema.shape.artifact_sha256,
  })
  .strict();

export const preparationPodUnitSchema = z.string().regex(/^malm-preparation-[a-f0-9]{32}$/u);

/** The preparation's own id: the 32-hex scope hash the coordinator unit carries. */
export const preparationIdSchema = z.string().regex(/^[a-f0-9]{32}$/u);

/**
 * One builder per preparation: its exact identity. It holds no Secret and no
 * ServiceAccount token, and the controller deletes it by its recorded UID.
 */
export const preparationBuilderIntentSchema = z
  .object({
    protocol: z.literal('controller_preparation_builder_v1'),
    unit: preparationPodUnitSchema,
    preparation_id: preparationIdSchema,
    namespace,
    name: z.string().regex(/^builder-[a-f0-9]{32}$/u),
    service_account_name: z.string().min(1).max(63),
    intent_id: z.uuid(),
    image,
    artifact_sha256: kubernetesLaunchIntentSchema.shape.artifact_sha256,
  })
  .strict();

export const preparationBuilderSchema = preparationBuilderIntentSchema
  .pick({
    protocol: true,
    unit: true,
    preparation_id: true,
    namespace: true,
    name: true,
  })
  .extend({
    uid: z.uuid(),
    pod_ip: z.union([z.ipv4(), z.ipv6()]),
    observed_at: z.iso.datetime(),
  })
  .strict();

export const childResourceAbsentSchema = z
  .object({
    name: z.string().min(1).max(253),
    uid: z.uuid(),
    absent: z.literal(true),
    replacement_uid: z.string().min(1).max(128).optional(),
    observed_at: z.iso.datetime(),
  })
  .strict();

/** Any object at a journaled name, read only to prove identity and audit a replacement. */
export const resourceCreateObservationSchema = z.looseObject({
  metadata: z.object({
    name: z.string(),
    uid: z.string().min(1),
    namespace: z.string().optional(),
    labels: z.record(z.string(), z.string()).optional(),
    annotations: z.record(z.string(), z.string()).optional(),
    deletionTimestamp: z.string().optional(),
  }),
});

export const childPodObservationSchema = z.object({
  metadata: z.object({
    name: z.string(),
    namespace: z.string(),
    uid: z.string(),
    deletionTimestamp: z.string().optional(),
    labels: z.object({
      'malm.io/runtime-intent': z.uuid(),
      'malm.io/runtime-name': z.string(),
      'malm-runtime': z.literal('child'),
    }),
  }),
  spec: z.object({
    nodeName: z.string().optional(),
    automountServiceAccountToken: z.literal(false),
    serviceAccountName: z.string().optional(),
    nodeSelector: z.record(z.string(), z.string()).optional(),
    tolerations: z
      .array(
        z.object({
          key: z.string().optional(),
          operator: z.string().optional(),
          value: z.string().optional(),
          effect: z.string().optional(),
        }),
      )
      .optional(),
    containers: z.tuple([
      z.object({
        name: z.literal('runtime'),
        image,
        volumeMounts: z.array(
          z.object({ name: z.string(), mountPath: z.string(), readOnly: z.boolean().optional() }),
        ),
      }),
    ]),
    volumes: z.array(
      z.object({
        name: z.string(),
        persistentVolumeClaim: z.object({ claimName: z.string() }).optional(),
        emptyDir: z.object({ sizeLimit: z.string().optional() }).optional(),
        projected: z
          .object({ defaultMode: z.number().int().optional(), sources: z.array(z.unknown()) })
          .optional(),
      }),
    ),
  }),
  status: z.object({
    phase: z.string(),
    conditions: z
      .array(z.object({ type: z.string(), status: z.string(), reason: z.string().optional() }))
      .optional(),
    containerStatuses: z
      .array(
        z.object({
          name: z.literal('runtime'),
          ready: z.boolean(),
          restartCount: z.number().int(),
        }),
      )
      .optional(),
  }),
});

export const childPolicyObservationSchema = z.object({
  metadata: z.object({
    name: z.string(),
    uid: z.uuid(),
    labels: z.object({
      'malm.io/runtime-intent': z.uuid(),
      'malm.io/runtime-name': z.string(),
      'malm-runtime': z.literal('child'),
    }),
  }),
  spec: z.object({
    podSelector: z
      .object({
        matchLabels: z.object({
          'malm.io/runtime-name': z.string(),
          'malm-runtime': z.literal('child'),
        }),
      })
      .strict(),
    policyTypes: z.array(z.enum(['Ingress', 'Egress'])),
    ingress: z.array(z.unknown()).optional(),
    egress: z.array(z.unknown()).optional(),
  }),
});

export const childConfigzSchema = z.object({
  kubeletconfig: z.object({
    podPidsLimit: z.union([z.number(), z.string()]).optional(),
  }),
});

/** An online child's admitted kube API egress rules. */
export const childPolicyEgressSchema = z.array(
  z
    .object({
      to: z.array(
        z.object({ ipBlock: z.object({ cidr: z.string().min(3).max(64) }).strict() }).strict(),
      ),
      ports: z.array(
        z.object({ protocol: z.literal('TCP'), port: z.number().int().min(1).max(65535) }).strict(),
      ),
    })
    .strict(),
);

/** A per-child identity's five grants, journaled by UID. */
export const childAccessSchema = z
  .object({
    intent_id: z.uuid(),
    reviewer_pod: z.string().regex(/^trial-[a-f0-9]{32}$/u),
    serviceaccount_uid: z.uuid(),
    role_uid: z.uuid(),
    rolebinding_uid: z.uuid(),
    clusterrole_uid: z.uuid(),
    clusterrolebinding_uid: z.uuid(),
    observed_at: z.iso.datetime(),
  })
  .strict();
export type ChildAccess = z.infer<typeof childAccessSchema>;

/** The read-back of one created grant before the pod exists. */
export const childAccessObservationSchema = z.looseObject({
  metadata: z.object({
    uid: z.uuid(),
    labels: z.object({ 'malm.io/runtime-intent': z.uuid() }),
    deletionTimestamp: z.string().optional(),
  }),
  automountServiceAccountToken: z.boolean().optional(),
  rules: z.array(z.unknown()).optional(),
  roleRef: z.unknown().optional(),
  subjects: z.array(z.unknown()).optional(),
});

/** The analysis entry's declared output record and artifact inventory. */
export const childAnalysisOutputSchema = z
  .object({
    directory: z.string().startsWith('/'),
    manifest: analysisCheckpointSchema,
  })
  .strict();

export const childControlSchema = z
  .object({
    protocol: z.literal('controller_child_v1'),
    operation: z.literal('stop'),
    kubeconfig: z.string().startsWith('/'),
    identity: childRuntimeIdentitySchema,
  })
  .strict();
export type ChildControlRequest = z.infer<typeof childControlSchema>;

export const childStopProofSchema = z
  .object({
    identity: childRuntimeIdentitySchema,
    node_runtime_absent: z.literal(true),
    policy_absent: z.literal(true),
    observed_at: z.iso.datetime(),
  })
  .strict();

/** The saved invocation fields the export path needs; the caller has validated it. */
export const gradeInvocationFilesSchema = z.looseObject({
  source: z.object({ files: z.array(checkpointFileSchema) }),
  baseline: z
    .object({ files: z.array(checkpointFileSchema) })
    .nullable()
    .optional(),
});

/** Only `files` is authoritative here; saved/main validates the full checkpoint later. */
export const gradeManifestSchema = z.looseObject({
  files: z.array(checkpointFileSchema),
});
