import { z } from 'zod';
import { sha256Schema } from '../inputs.schema.ts';
import { preparationOptionsSchema, workerPreparationRequestSchema } from './owner.schema.ts';
import {
  preparationFinishedSchema,
  preparationPodFinishedSchema,
  preparationPodStoppedSchema,
  preparationResourceStoppedSchema,
} from './resources.schema.ts';
import { preparedEvalCandidateSchema } from '../../preparation/prepared-eval-candidate.schema.ts';

export const controllerPreparationExitSchema = z
  .object({ code: z.number().int().nullable() })
  .strict();

export const controllerPreparationInvocationSchema = z
  .object({
    operation: z.enum(['prepare', 'observe', 'observe-before-launch']),
    request: workerPreparationRequestSchema,
  })
  .strict();

export const preparationImageExportSchema = z
  .object({
    protocol: z.literal('preparation_image_export_v1'),
    owner: preparationOptionsSchema.shape.owner,
    candidate_sha256: sha256Schema,
    archive: z.string().startsWith('/').max(4096),
    archive_sha256: sha256Schema,
    archive_bytes: z.number().int().positive(),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    image_id: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    platform: z.enum(['linux/arm64', 'linux/amd64']),
  })
  .strict();

export const portablePreparationResultSchema = z
  .object({
    candidate: preparedEvalCandidateSchema,
    image_export: preparationImageExportSchema,
    stopped: preparationPodStoppedSchema,
  })
  .strict();

const preparedObservationSchema = z
  .object({ outcome: z.literal('prepared'), preparation: portablePreparationResultSchema })
  .strict();
const failedObservationSchema = z.union([
  z.object({ outcome: z.literal('failed'), stopped: preparationFinishedSchema }).strict(),
  z.object({ outcome: z.literal('failed'), pod: preparationPodFinishedSchema }).strict(),
]);
export const controllerPreparationObservationSchema = z.union([
  preparedObservationSchema,
  failedObservationSchema,
]);

export const preparationBeforeLaunchObservationSchema = z
  .object({ preparation_sha256: sha256Schema, stopped: preparationResourceStoppedSchema })
  .strict();

export const preparedRegistryImageSchema = z
  .object({
    protocol: z.literal('prepared_registry_image_v1'),
    image: z
      .string()
      .max(512)
      .regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/u),
    digest: preparationImageExportSchema.shape.digest,
    config_digest: preparationImageExportSchema.shape.digest,
    platform: preparationImageExportSchema.shape.platform,
    image_id: preparationImageExportSchema.shape.image_id,
    archive_sha256: sha256Schema,
    verified_bytes: z.number().int().positive(),
    verified_files: z.number().int().positive().max(1030),
  })
  .strict();

export const controllerPreparedImageSchema = z
  .object({
    protocol: z.literal('controller_prepared_image_v1'),
    artifact_sha256: sha256Schema,
    preparation: portablePreparationResultSchema,
    registry: preparedRegistryImageSchema,
  })
  .strict();
