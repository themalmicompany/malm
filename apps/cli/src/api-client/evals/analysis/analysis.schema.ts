import { z } from 'zod';
import { analysisRequestSchema, analysisSourceSchema, sha256Schema } from '@malm/eval-contracts';
import { setupBindingSchema } from '../setup/setup.schema.ts';
import { executionIdsSchema } from '../execution/execution.schema.ts';
export const analysisOptionsSchema = executionIdsSchema
  .extend({
    dryRun: z.boolean().default(false),
    yes: z.boolean().default(false),
    replace: z.boolean().default(false),
    reviewer: z.coerce.number().int().min(0).max(7).default(0),
    inventory: z.boolean().default(false),
    source: analysisSourceSchema.default('finalized'),
    receipt: z.string().min(1).optional(),
    resume: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (value) =>
      !(value.dryRun && (value.yes || value.resume || value.receipt)) &&
      !(value.resume && (value.receipt || value.replace)) &&
      !(value.inventory && !value.dryRun) &&
      !(value.source === 'ready' && value.inventory),
    'Use a preview with optional inventory, new authorization or unchanged receipt replay. A ready source supports authorization but not --inventory.',
  );
export const analysisReadOptionsSchema = executionIdsSchema
  .extend({ analysis: z.uuid(), output: z.string().min(1).optional() })
  .strict();
export const analysisReceiptSchema = setupBindingSchema
  .extend({
    schema_version: z.literal(1),
    evaluation_id: z.uuid(),
    execution_id: z.uuid(),
    request: analysisRequestSchema,
    source: analysisSourceSchema.default('finalized'),
    request_sha256: sha256Schema,
    created_at: z.iso.datetime(),
  })
  .strict();
