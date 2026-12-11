import { z } from 'zod';
import { sha256 } from '@malm/contracts';
import { controllerActionClaimSchema } from './action.schema.ts';
import { checkpointReferenceSchema, sha256Schema } from '../inputs.schema.ts';
import { trialSelectionSchema } from '../execution.schema.ts';
import { executionTrialProgressSchema } from '../execution-status.schema.ts';
import { checkpointFileSchema } from '../checkpoint.schema.ts';
import { controllerRuntimeResultSchema } from './runtime.schema.ts';
import { controllerSavedTrialHeadSchema } from './saved.schema.ts';

export const controllerTrialVerdictSchema = z
  .object({
    manifest_sha256: sha256Schema,
    trial_id: trialSelectionSchema.shape.trial_id,
    attempt: trialSelectionSchema.shape.attempt,
    grade_sha256: sha256Schema.nullable(),
    verdict: z.enum(['passed', 'failed', 'incomplete']),
  })
  .strict()
  .refine((outcome) => outcome.verdict === 'incomplete' || outcome.grade_sha256 !== null);

export const controllerGradingSummarySchema = z
  .object({
    total: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    incomplete: z.number().int().nonnegative(),
  })
  .strict()
  .refine((summary) => summary.total === summary.passed + summary.failed + summary.incomplete);

export const controllerResultEntrySchema = trialSelectionSchema
  .extend({
    ordinal: z.number().int().nonnegative(),
    status: z.enum(['completed', 'failed', 'cancelled', 'unknown']),
    task_may_have_started: z.boolean(),
    checkpoint: checkpointReferenceSchema.nullable(),
    grading: controllerTrialVerdictSchema.optional(),
    grading_revision: controllerSavedTrialHeadSchema.optional(),
  })
  .strict()
  .refine(
    (entry) =>
      !entry.grading_revision ||
      (entry.grading_revision.trial_id === entry.trial_id &&
        entry.grading_revision.attempt === entry.attempt &&
        entry.grading_revision.source_sha256 === entry.checkpoint?.sha256),
    'Saved grading must preserve the exact original trial checkpoint.',
  )
  .refine(
    (entry) =>
      (!entry.checkpoint || entry.task_may_have_started) &&
      (Boolean(entry.checkpoint) || entry.status !== 'completed'),
    'Only a started attempt has a checkpoint; a completed one needs it.',
  )
  .refine(
    (entry) =>
      !entry.grading ||
      (entry.grading.trial_id === entry.trial_id &&
        entry.grading.attempt === entry.attempt &&
        entry.grading.manifest_sha256 === entry.checkpoint?.sha256),
    'Retained grading must reference this exact trial checkpoint.',
  );

/** Pages contain immutable references; native checkpoint file and byte limits stay unchanged. */
export const controllerResultPageSchema = controllerActionClaimSchema
  .extend({
    protocol: z.literal('controller_result_page_v1'),
    selection_sha256: sha256Schema,
    entries: z.array(controllerResultEntrySchema).min(1).max(100),
    next: checkpointReferenceSchema.nullable(),
  })
  .strict()
  .refine(
    (page) =>
      page.entries.every(
        (entry) =>
          !entry.grading_revision ||
          (entry.grading_revision.org_id === page.org_id &&
            entry.grading_revision.evaluation_id === page.evaluation_id &&
            entry.grading_revision.execution_id === page.execution_id &&
            entry.grading_revision.action_revision <= page.action_revision),
      ),
    'Saved revisions must belong to this execution and precede the acknowledged parent.',
  )
  .refine(
    (page) =>
      page.entries.every(
        (entry, index) => index === 0 || entry.ordinal > (page.entries[index - 1]?.ordinal ?? -1),
      ),
    'Result pages must preserve strictly increasing selected ordinals.',
  );

/** Trial states that keep a selection open. */
const openTrialStates = [
  'retained',
  'queued',
  'preparing',
  'running',
  'finalizing',
  'stopping',
] as const;

export const controllerExecutionSummarySchema = controllerActionClaimSchema
  .extend({
    protocol: z.literal('controller_execution_checkpoint_v1'),
    sequence: z.number().int().positive(),
    status: z.enum(['completed', 'failed', 'cancelled', 'unknown']),
    config_sha256: sha256Schema,
    input_sha256: sha256Schema,
    preparation_sha256: sha256Schema.nullable(),
    selection_sha256: sha256Schema,
    progress: executionTrialProgressSchema,
    result_pages: checkpointReferenceSchema.nullable(),
    result_entries: z.number().int().nonnegative(),
    redaction_checked: z.boolean(),
    grading: controllerGradingSummarySchema.optional(),
  })
  .strict()
  .refine(
    (manifest) =>
      openTrialStates.every((state) => manifest.progress[state] === 0) &&
      manifest.result_entries <= manifest.progress.total &&
      (!manifest.grading || manifest.grading.total === manifest.progress.total) &&
      Boolean(manifest.result_pages) === manifest.result_entries > 0,
    'Parent results require a closed selection and complete bounded result pages.',
  );

export const controllerExecutionCheckpointSchema = controllerExecutionSummarySchema
  .safeExtend({
    inline_report_html: z.string().max(128 * 1024),
    files: z.array(checkpointFileSchema.extend({ path: z.literal('report.html') })).length(1),
  })
  .refine((manifest) => {
    const bytes = Buffer.from(manifest.inline_report_html);
    return (
      bytes.length <= 128 * 1024 &&
      manifest.files[0]?.bytes === bytes.length &&
      manifest.files[0].sha256 === sha256(bytes)
    );
  }, 'The bounded inline report must match its acknowledged file inventory.');

export const controllerExecutionResultHeadSchema = controllerActionClaimSchema
  .extend({
    protocol: z.literal('controller_execution_results_v1'),
    manifest_sha256: sha256Schema,
    checkpoint: checkpointReferenceSchema,
    status: controllerExecutionCheckpointSchema.shape.status,
  })
  .strict();

export const controllerReportInvocationSchema = z
  .object({
    directory: z.string().startsWith('/').max(4096),
    summary: controllerExecutionSummarySchema,
    interactive: z.boolean().optional(),
  })
  .strict();

export const controllerInteractiveReportFileSchema = checkpointFileSchema.extend({
  path: z.literal('interactive-report.html'),
});

export const controllerReportReplySchema = z
  .object({
    path: z.string().startsWith('/'),
    bytes: z
      .number()
      .int()
      .nonnegative()
      .max(128 * 1024),
    sha256: sha256Schema,
    interactive: controllerInteractiveReportFileSchema.optional(),
    resources: controllerRuntimeResultSchema.shape.resources,
  })
  .strict();

export const controllerResultPageQuerySchema = z
  .object({
    baseline: sha256Schema.optional(),
    cursor: z.string().min(1).max(4096).optional(),
  })
  .strict();

export const controllerResultPageResponseSchema = z
  .object({ checkpoint_sha256: sha256Schema, page: controllerResultPageSchema.nullable() })
  .strict();
