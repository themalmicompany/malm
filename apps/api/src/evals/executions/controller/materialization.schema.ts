import { z } from 'zod';
import {
  hostedEvalConfigSchema,
  trialSelectionManifestSchema,
  workRequestSchema,
} from '@malm/eval-contracts';

export const materializationScopeSchema = z.object({ org_id: z.uuid(), execution_id: z.uuid() });
export const materializationRowSchema = z.object({
  config: hostedEvalConfigSchema,
  selection_manifest: trialSelectionManifestSchema,
  materialized_count: z.coerce.number().int().nonnegative(),
  materialization_complete: z.boolean(),
  work_request: workRequestSchema,
});
