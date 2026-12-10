import { z } from 'zod';
import {
  controllerTrialCheckpointSchema,
  controllerExecutionCheckpointSchema,
  executionSchema,
  controllerSavedTrialCheckpointSchema,
  controllerSavedTrialHeadSchema,
  sha256Schema,
} from '@malm/eval-contracts';

export const downloadRehearsalSchema = z
  .object({
    migration_database_url: z.url(),
    database_url: z.url(),
    endpoint: z.url(),
    access_key: z.string().min(1),
    secret_key: z.string().min(1),
    bucket: z.string().startsWith('malm-fixture-'),
    region: z.string(),
    output: z.string().startsWith('/'),
    manifest: z.union([controllerTrialCheckpointSchema, controllerExecutionCheckpointSchema]),
    expected_verdict: z.enum(['passed', 'failed', 'incomplete']).default('passed'),
    native_rerun: z.boolean().default(false),
    saved_actions: z.boolean().default(false),
    saved_judge: z.boolean().default(false),
    throughput_source: z.string().startsWith('/').optional(),
    post_storage_restart: z.boolean().default(true),
    rerun_node: z
      .string()
      .regex(/^malm-k3s-portable-[a-f0-9]{8}$/u)
      .optional(),
    rerun_admission: z.boolean().default(false),
    resume_rerun_receipt: z.string().startsWith('/').optional(),
    resume_saved_receipt: z.string().startsWith('/').optional(),
    saved_fault_control: z.string().startsWith('/').optional(),
    saved_fault: z.enum(['commit-crash', 'queued-cancel', 'reviewer-recovery']).optional(),
    saved_rows_before: z.number().int().nonnegative().optional(),
    historical_parent: controllerExecutionCheckpointSchema.optional(),
  })
  .strict();
export const cliSuccessSchema = z
  .object({ schema_version: z.literal('1.0.0'), ok: z.literal(true), data: z.json() })
  .strict();
export const cliSavedSuccessSchema = cliSuccessSchema.extend({
  schema_version: z.literal('2.0.0'),
  next: z.string(),
});
export const controllerDownloadReceiptSchema = z.object({
  complete: z.literal(true),
  manifest: controllerExecutionCheckpointSchema,
  execution_summary_path: z.literal('execution-summary.html').optional(),
});
export const controllerNativeDownloadReceiptSchema = z.object({
  complete: z.literal(true),
  manifest: controllerTrialCheckpointSchema,
});
export const controllerSavedDownloadReceiptSchema = z
  .object({
    schema_version: z.literal(1),
    protocol: z.literal('controller_saved_download_v1'),
    checkpoint_sha256: sha256Schema,
    manifest: controllerSavedTrialCheckpointSchema,
    head: controllerSavedTrialHeadSchema,
    complete: z.literal(true),
  })
  .strict();
export const cliProcessFailureSchema = z.object({
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  code: z.number().optional(),
});
export const cliSubmissionResultSchema = z
  .object({ execution: executionSchema, receipt_path: z.string(), resumed: z.boolean() })
  .strict();
export const cliSavedSubmissionResultSchema = z
  .object({
    execution: z.looseObject({ request_id: z.string(), action: z.literal('rerun') }),
    receipt_path: z.string(),
    resumed: z.boolean(),
    next_action: z
      .object({ argv: z.array(z.string()), cwd: z.string(), actor: z.literal('agent') })
      .strict(),
  })
  .strict();
export const readRetryAfterSchema = z.coerce.number().int().min(1).max(5);
export const throughputCountsSchema = z
  .object({
    materialized: z.number().int().nonnegative().max(100),
    admitted: z.number().int().nonnegative().max(100),
    running: z.number().int().nonnegative().max(100),
    queued: z.number().int().nonnegative().max(100),
    captured: z.number().int().nonnegative().max(100),
    released: z.number().int().nonnegative().max(100),
    model_in_flight: z.number().int().nonnegative().max(100),
    model_uncertain: z.number().int().nonnegative().max(100),
  })
  .strict();
