import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import {
  executionSubmissionSchema,
  sha256Schema,
  executionPreviewSchema,
} from '@malm/eval-contracts';
import { setupBindingSchema } from '../setup/setup.schema.ts';

export const executeOptionsSchema = z
  .object({
    evaluation: resourceIdSchema,
    dryRun: z.boolean().default(false),
    trial: z.array(z.string().min(1).max(120)).default([]),
    receipt: z.string().min(1).optional(),
    resume: z.string().min(1).optional(),
    claudePlan: z.union([z.literal(true), z.string().min(1)]).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.resume && (value.receipt || value.dryRun || value.trial.length || value.claudePlan)) {
      context.addIssue({
        code: 'custom',
        message:
          'Resume only the original request, without new receipt, dry-run, trial or plan flags.',
      });
    }
    if (value.dryRun && value.claudePlan) {
      context.addIssue({
        code: 'custom',
        message: 'A dry-run preview does not create an execution or a Claude plan Secret.',
      });
    }
  });
export const previewSchema = executionPreviewSchema;
export const submissionReceiptSchema = setupBindingSchema
  .extend({
    schema_version: z.literal(1),
    evaluation_id: resourceIdSchema,
    request: executionSubmissionSchema,
    request_sha256: sha256Schema,
    created_at: z.iso.datetime(),
    execution_id: resourceIdSchema.optional(),
  })
  .strict();
