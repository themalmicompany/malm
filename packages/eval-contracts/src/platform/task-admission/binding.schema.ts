import { z } from 'zod';
import { workerScopeSchema } from '../worker.schema.ts';
import { resourceIdSchema } from '@malm/contracts';
import { executionResourcesSchema, trialSelectionSchema } from '../execution.schema.ts';
import { sha256Schema } from '../inputs.schema.ts';

export const workerTaskBindingSchema = workerScopeSchema
  .extend({
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    config_sha256: sha256Schema,
    input_sha256: sha256Schema,
    preparation_sha256: sha256Schema,
    resources: executionResourcesSchema,
    selected_trials: z.array(trialSelectionSchema).min(1),
  })
  .strict();
