import { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { sha256Schema } from '../inputs.schema.ts';

export const trialSelectionManifestSchema = z
  .object({
    protocol: z.literal('trial_selection_v1'),
    config_sha256: sha256Schema,
    matrix_size: z.number().int().positive(),
    count: z.number().int().positive(),
    ordinals: z.array(z.number().int().nonnegative()).min(1).optional(),
    sha256: sha256Schema,
  })
  .strict()
  .superRefine((manifest, context) => {
    const { sha256, ...definition } = manifest;
    if (
      canonicalJson(toJsonValue(definition)).hash !== sha256 ||
      manifest.count !== (manifest.ordinals?.length ?? manifest.matrix_size) ||
      manifest.ordinals?.some(
        (ordinal, index, ordinals) =>
          ordinal >= manifest.matrix_size || (index > 0 && ordinal <= (ordinals[index - 1] ?? -1)),
      ) ||
      JSON.stringify(manifest).length > 1048576
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'Selection must have a canonical hash, count and ordered matrix ordinals within its metadata allowance.',
      });
    }
  });
export type TrialSelectionManifest = z.infer<typeof trialSelectionManifestSchema>;
