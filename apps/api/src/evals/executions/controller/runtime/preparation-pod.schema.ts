import { z } from 'zod';
import { trialLaunchIntentSchema } from '@malm/eval-contracts';
import { preparationIdSchema, preparationPodUnitSchema } from './child.schema.ts';

const namespace = trialLaunchIntentSchema.shape.namespace;
const image = trialLaunchIntentSchema.shape.image;

export const preparationPodNameSchema = z.string().regex(/^preparation-[a-f0-9]{32}$/u);

export const preparationPodIntentSchema = z
  .object({
    protocol: z.literal('controller_preparation_pod_v1'),
    unit: preparationPodUnitSchema,
    entry: z.literal('controller-prepare.js'),
    namespace,
    name: preparationPodNameSchema,
    intent_id: z.uuid(),
    image,
    disk_mib: z.number().int().positive().max(16320),
    artifact_sha256: trialLaunchIntentSchema.shape.artifact_sha256,
    service_account_name: z.string().min(1).max(63),
  })
  .strict();

export const preparationPodPlacementSchema = z
  .object({
    protocol: z.literal('controller_preparation_pod_v1'),
    unit: preparationPodUnitSchema,
    namespace,
    name: preparationPodNameSchema,
    uid: z.string().min(1).max(128),
    node_name: z.string().min(1).max(253),
    node_uid: z.string().min(1).max(128),
    pod_pids_limit: z.literal(128),
    intent_id: z.uuid(),
    artifact_sha256: trialLaunchIntentSchema.shape.artifact_sha256,
  })
  .strict();

export const preparationPodObservationSchema = z.looseObject({
  metadata: z.object({
    name: z.string(),
    namespace: z.string(),
    uid: z.string(),
    deletionTimestamp: z.string().optional(),
    labels: z.object({
      'malm.io/runtime-intent': z.uuid(),
      'malm.io/runtime-name': z.string(),
      'app.kubernetes.io/component': z.literal('preparation-coordinator'),
      'malm.io/preparation-id': preparationIdSchema.optional(),
    }),
  }),
  spec: z.object({
    nodeName: z.string().optional(),
    automountServiceAccountToken: z.literal(false),
    serviceAccountName: z.string(),
    containers: z
      .array(
        z.object({
          name: z.literal('runtime'),
          image,
          volumeMounts: z.array(
            z.object({ name: z.string(), mountPath: z.string(), readOnly: z.boolean().optional() }),
          ),
        }),
      )
      .min(1),
    volumes: z.array(z.unknown()),
  }),
  status: z.object({
    phase: z.string(),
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

export const preparationBuilderPodObservationSchema = z.looseObject({
  metadata: z.object({
    name: z.string(),
    namespace: z.string(),
    uid: z.string(),
    deletionTimestamp: z.string().optional(),
    labels: z.object({
      'malm.io/runtime-intent': z.uuid(),
      'app.kubernetes.io/component': z.literal('preparation-builder'),
      'malm.io/preparation-id': preparationIdSchema,
    }),
  }),
  spec: z.object({
    automountServiceAccountToken: z.literal(false),
    serviceAccountName: z.string(),
    initContainers: z.array(z.unknown()).max(0).optional(),
    ephemeralContainers: z.array(z.unknown()).max(0).optional(),
    containers: z.tuple([
      z.object({
        name: z.literal('buildkitd'),
        image,
        env: z
          .array(
            z.object({
              valueFrom: z
                .object({
                  secretKeyRef: z.never().optional(),
                })
                .optional(),
            }),
          )
          .optional(),
        envFrom: z.array(z.unknown()).max(0).optional(),
      }),
    ]),
    volumes: z.array(z.unknown()),
  }),
  status: z.object({
    phase: z.string(),
    podIP: z.string().optional(),
    containerStatuses: z
      .array(
        z.object({
          name: z.literal('buildkitd'),
          ready: z.boolean(),
          restartCount: z.number().int(),
        }),
      )
      .optional(),
  }),
});
