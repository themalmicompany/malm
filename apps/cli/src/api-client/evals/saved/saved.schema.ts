import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import { executionRenderRequestSchema, sha256Schema } from '@malm/eval-contracts';
import { executeOptionsSchema } from '../submission/submission.schema.ts';
import { setupBindingSchema } from '../setup/setup.schema.ts';
import { executionIdsSchema } from '../execution/execution.schema.ts';

export const savedActionOptionsSchema = executeOptionsSchema.safeExtend({
  execution: executionIdsSchema.shape.execution,
  baseline: sha256Schema.optional(),
});
export const savedActionReceiptSchema = setupBindingSchema
  .extend({
    schema_version: z.literal(1),
    action: z.enum(['grade', 'rerun', 'render', 'judge']),
    evaluation_id: resourceIdSchema,
    execution_id: resourceIdSchema,
    request: executionRenderRequestSchema,
    request_sha256: sha256Schema,
    created_at: z.iso.datetime(),
    accepted_action_revision: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (receipt) => receipt.action === 'render' || receipt.request.trials.length > 0,
    'Only whole-parent rendering accepts an empty trial selection.',
  );
