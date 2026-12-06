import {
  controllerActionClaimSchema,
  controllerExecutionActionSchema,
  controllerPreparationInvocationSchema,
  portablePreparationResultSchema,
  preparationImageExportSchema,
} from '@malm/eval-contracts';
import { z } from 'zod';

const sha256 = preparationImageExportSchema.shape.archive_sha256;
export const preparationIntentSchema = controllerPreparationInvocationSchema.extend({
  scope: controllerActionClaimSchema,
  artifact_sha256: controllerExecutionActionSchema.shape.artifact_sha256,
});
export const preparationIssuedSchema = preparationIntentSchema.pick({
  scope: true,
  artifact_sha256: true,
});
export const publishRequestedSchema = preparationIssuedSchema.extend({
  grant: z.uuid(),
  archive_sha256: sha256,
});

const transferFile = {
  sha256,
  bytes: z.number().int().positive(),
};

export const builderTransferInventorySchema = z.strictObject({
  archive: z.strictObject({
    ...transferFile,
    path: z
      .string()
      .max(128)
      .regex(/^candidate-build-[A-Za-z0-9]+\/candidate\.tar$/u),
  }),
  evidence: z
    .array(
      z.strictObject({
        ...transferFile,
        path: z
          .string()
          .max(128)
          .regex(/^candidate-build-[A-Za-z0-9]+\/probes\/(?:verified|file-[0-9]+)$/u),
      }),
    )
    .min(1)
    .max(16),
});

export const archiveReceiptSchema = z.strictObject({
  coordinator_uid: z.uuid(),
  builder_uid: z.uuid(),
  preparation: portablePreparationResultSchema,
  inventory: builderTransferInventorySchema,
});
export const baseExportSchema = z.strictObject({
  sha256,
  bytes: z.number().int().positive(),
  unpacked_bytes: z.number().int().positive(),
});
export const validatedImageSchema = z.strictObject({
  config_digest: preparationImageExportSchema.shape.image_id,
});
