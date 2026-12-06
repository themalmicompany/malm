import { z } from 'zod';
import { trialSelectionManifestSchema } from '@malm/eval-contracts';

export const trialPageStateSchema = z.object({
  selection_manifest: trialSelectionManifestSchema.nullable(),
  materialized_count: z.coerce.number().int().nonnegative(),
  materialization_complete: z.boolean(),
});
