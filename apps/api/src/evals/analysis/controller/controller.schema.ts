import { z } from 'zod';
import {
  sha256Schema,
  analysisArtifactLimits,
  analysisCheckpointSchema,
  analysisPreparationSchema,
} from '@malm/eval-contracts';
export const analysisPreparedSchema = z
  .object({
    input_sha256: sha256Schema,
    evidence_bytes: z.number().int().nonnegative().max(analysisArtifactLimits.bytes),
    evidence_files: z
      .number()
      .int()
      .positive()
      .max(analysisArtifactLimits.files - 2),
  })
  .strict();
export const analysisOutputSchema = z
  .object({ directory: z.string().startsWith('/'), manifest: analysisCheckpointSchema })
  .strict();
export const analysisIntentSchema = z
  .object({ invocation: analysisPreparationSchema, artifact_sha256: sha256Schema })
  .strict();
export const analysisLaunchSchema = z
  .object({
    input_sha256: sha256Schema,
    source_sha256: sha256Schema,
    settings_sha256: sha256Schema,
  })
  .strict();
