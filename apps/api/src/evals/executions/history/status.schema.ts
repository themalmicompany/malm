import {
  controllerFailureCauseSchema,
  controllerSavedReviewerSchema,
  executionCapacityWaitSchema,
  executionSchema,
} from '@malm/eval-contracts';
import { z } from 'zod';

export const kubernetesStatusExecutionSchema = z.object(executionSchema.shape).pick({
  id: true,
  org_id: true,
  evaluation_id: true,
  status: true,
  cancel_requested_at: true,
  selected_trials: true,
  selection_manifest: true,
  work_request: true,
});
export const executionReviewerReleaseSchema = z.object({
  placement_requested: controllerSavedReviewerSchema.shape.placement_requested.optional(),
  launch_requested: controllerSavedReviewerSchema.shape.launch_requested.optional(),
  identity: controllerSavedReviewerSchema.shape.identity.optional(),
  stop_proof: controllerSavedReviewerSchema.shape.stop_proof.optional(),
  release_proof: controllerSavedReviewerSchema.shape.release_proof.optional(),
});

const timestamp = z
  .union([z.date(), z.iso.datetime(), z.null()])
  .transform((value) =>
    value === null ? null : value instanceof Date ? value.toISOString() : value,
  );
export const executionAttemptStatusRowSchema = z.object({
  org_id: z.string(),
  execution_id: z.string(),
  trial_id: z.string(),
  attempt: z.coerce.number().int().positive(),
  request_id: z.string(),
  controller_id: z.string().nullable(),
  controller_epoch: z.coerce.number().int().nonnegative(),
  status: z.enum([
    'queued',
    'preparing',
    'running',
    'finalizing',
    'completed',
    'failed',
    'stopping',
    'cancelled',
    'unknown',
  ]),
  claimed_at: timestamp,
  start_granted_at: timestamp,
  released_at: timestamp,
  task_may_have_started: z.boolean(),
  pod_identity: z.unknown(),
  safe_failure: z.unknown(),
  capture_checkpoint_applied_at: timestamp,
  checkpoint_sha256: z.string().nullable(),
  capture_state: z.string().nullable(),
  capture_sha256: z.string().nullable(),
  stop_proof: z.unknown(),
  release_proof: z.unknown(),
  release_receipt_pending: z.string().nullable(),
  capture_outcome: z.unknown(),
  saved_outcome: z.unknown(),
  verdict: z.string().nullable(),
});
export const executionReviewStatusRowSchema = z.object({
  trial_id: z.string(),
  attempt: z.coerce.number().int().positive(),
  request_id: z.string(),
  state: z.enum(['queued', 'requested', 'verified', 'failed', 'cancelled', 'unknown']),
  automatic: z.boolean(),
  action_state: z.string().nullable(),
  checkpoint_sha256: z.string().nullable(),
  claimed_at: timestamp,
  launch_granted_at: timestamp,
  grade_committed_at: timestamp,
  reviewer: z.unknown(),
});
export const unmaterializedDispositionSchema = z.enum(['failed', 'cancelled']).nullable();
export const executionStatusMetadataRowSchema = z.object({
  result_head: z.unknown(),
  checkpoint: z.unknown(),
  preparation_failure: controllerFailureCauseSchema.nullable(),
  execution_failure: controllerFailureCauseSchema.nullable(),
  capacity_wait: executionCapacityWaitSchema.nullable(),
});

export type ExecutionAttemptStatusRow = z.infer<typeof executionAttemptStatusRowSchema>;
export type ExecutionReviewStatusRow = z.infer<typeof executionReviewStatusRowSchema>;
export type ExecutionReviewState = z.infer<typeof executionReviewStatusRowSchema.shape.state>;
