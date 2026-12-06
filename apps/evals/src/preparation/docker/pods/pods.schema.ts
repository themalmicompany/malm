import { z } from 'zod';
import { sha256Schema } from '@malm/eval-contracts';
import { PreparationPodError as PodModeError } from '../../pod-mode.ts';

export const preparationPodFailureCodeSchema = z.enum([
  'PREPARATION_POD_ACCESS_MISSING',
  'PREPARATION_POD_INVALID',
  'PREPARATION_POD_FAILED',
  'PREPARATION_POD_HELD',
  'PREPARATION_POD_UNCERTAIN',
  'PREPARATION_POD_UNSUPPORTED',
  'PREPARATION_POD_OUTPUT_TOO_LARGE',
  'PREPARATION_POD_OUTPUT_EXCEEDED',
  'PREPARATION_POD_IMAGE_UNVERIFIED',
  'PREPARATION_POD_REGISTRY_UNCONFIGURED',
  'PREPARATION_POD_USER_UNSUPPORTED',
  'PREPARATION_POD_SECRET_ENV_UNSUPPORTED',
]);
export type PreparationPodFailureCode = z.infer<typeof preparationPodFailureCodeSchema>;

/**
 * A run-pod failure the coordinator reports as its refusal. It extends the
 * coordinator's pod-mode error so `instanceof` in the entry point classifies
 * every refusal with the same class, and keeps the stable code as its `code`.
 */
export class PreparationPodError extends PodModeError {
  constructor(code: PreparationPodFailureCode, detail: string) {
    super(code, detail);
    this.name = 'PreparationPodError';
  }
}

const names = z
  .record(z.string(), z.string())
  .nullish()
  .transform((value) => value ?? {});
const containerIdentity = z.string().regex(/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u);
const podName = z
  .string()
  .regex(/^[a-z0-9](?:[-a-z0-9.]*[a-z0-9])?$/u)
  .max(253);

/** The Kubernetes Status fields a refusal reads back, including admission causes. */
export const preparationPodStatusDetailsSchema = z.object({
  message: z.string().optional(),
  reason: z.string().optional(),
  details: z
    .object({
      causes: z
        .array(z.object({ reason: z.string().optional(), message: z.string().optional() }))
        .optional(),
    })
    .optional(),
});
const containerStateSchema = z
  .object({
    waiting: z.object({ reason: z.string().optional(), message: z.string().optional() }).optional(),
    running: z.object({}).optional(),
    terminated: z
      .object({
        exitCode: z.number().int(),
        reason: z.string().optional(),
        message: z.string().optional(),
      })
      .optional(),
  })
  .optional();

/**
 * Only the pod fields a preparation run needs and the fields its placement reads
 * back. Unknown API fields are dropped so a server upgrade cannot fail the parse.
 */
export const preparationPodObservationSchema = z.object({
  metadata: z.object({
    name: podName,
    namespace: z.string(),
    uid: z.uuid(),
    deletionTimestamp: z.string().nullish(),
    labels: names,
    annotations: names,
  }),
  spec: z.object({
    containers: z
      .array(z.object({ name: containerIdentity, image: z.string().min(1) }))
      .min(1)
      .max(1),
  }),
  status: z
    .object({
      phase: z.string().optional(),
      containerStatuses: z
        .array(z.object({ ready: z.boolean().optional(), state: containerStateSchema }))
        .optional(),
      initContainerStatuses: z.array(z.object({ state: containerStateSchema })).optional(),
    })
    .optional(),
});
export type PreparationPodObservation = z.infer<typeof preparationPodObservationSchema>;

export const preparationPodIntentSchema = z
  .object({
    schema_version: z.literal(1),
    preparation_sha256: sha256Schema,
    operation_id: z.uuid(),
    name: podName,
    namespace: z.string().min(1).max(253),
    spec_sha256: sha256Schema,
    create_id: z.uuid(),
    created_at: z.iso.datetime(),
  })
  .strict();

export const preparationPodCreatedSchema = z
  .object({
    schema_version: z.literal(1),
    intent_sha256: sha256Schema,
    uid: z.uuid(),
  })
  .strict();

export const preparationPodRemovedSchema = z
  .object({
    schema_version: z.literal(1),
    created_sha256: sha256Schema,
    uid: z.uuid(),
    exit_code: z.number().int().nullable(),
    pod_absent: z.literal(true),
    observed_at: z.iso.datetime(),
  })
  .strict();
