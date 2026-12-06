import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';

import { sha256Schema } from './inputs.schema.ts';
import { trialSelectionSchema } from './execution.schema.ts';
import { workerScopeSchema, supervisorIdentitySchema } from './worker.schema.ts';

export const workerAcceptanceBasisSchema = workerScopeSchema
  .extend({
    schema_version: z.literal(1),
    launch_protocol: z.literal('controller_before_prepare_v1'),
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    worker_id: resourceIdSchema,
    action_revision: z.number().int().positive(),
    release_hash: sha256Schema,
    config_sha256: sha256Schema,
    input_sha256: sha256Schema,
    selected_trials: z.array(trialSelectionSchema).min(1),
    supervisor: supervisorIdentitySchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (
      new Set(value.selected_trials.map((trial) => trial.trial_id)).size !==
      value.selected_trials.length
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Acceptance must bind one selected attempt per trial.',
      });
    }
  });
