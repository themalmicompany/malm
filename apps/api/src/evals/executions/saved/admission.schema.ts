import { z } from 'zod';
import { actorSchema } from '@malm/contracts';
import {
  checkpointReferenceSchema,
  controllerExecutionActionSchema,
  controllerExecutionResultHeadSchema,
  controllerPreparedImageSchema,
  executionResourcesSchema,
  hostedEvalConfigSchema,
  preparedEvalCandidateSchema,
  sha256Schema,
  workRequestSchema,
} from '@malm/eval-contracts';
import { storedExecutionSelectionSchema } from '../../database/tables/schemas.schema.ts';

/** The request fields the admission guards accept; the route already parsed and hashed them. */
export const admissionRequestSchema = z.object({
  request_id: z.uuid(),
  request_hash: sha256Schema,
  baseline_sha256: sha256Schema,
  action_revision: z.number().int().min(1).max(2147483646),
  requested_by: actorSchema,
});

export const admissionTrialSchema = z
  .object({
    trial_id: z.string().min(1).max(120),
    attempt: z.number().int().min(1).max(9999999999),
  })
  .strict();
export const admissionTrialsSchema = z.array(admissionTrialSchema);

/** The locked execution, its current request and controller state. */
export const admissionWorkRowSchema = z.object({
  org_id: z.uuid(),
  evaluation_id: z.uuid(),
  execution_id: z.uuid(),
  status: z.string(),
  config: hostedEvalConfigSchema,
  selection: storedExecutionSelectionSchema,
  is_materialized: z.boolean(),
  current_request_id: z.uuid(),
  request: workRequestSchema,
  resources: executionResourcesSchema,
  organization_live: z.boolean(),
  action: controllerExecutionActionSchema.nullable(),
  preparation: preparedEvalCandidateSchema.nullable(),
  prepared_image: controllerPreparedImageSchema.nullable(),
  checkpoint: checkpointReferenceSchema.nullable(),
  result_head: controllerExecutionResultHeadSchema.nullable(),
  output_reserved: z.boolean(),
  live_attempt: z.boolean(),
  saved_actions_held: z.boolean(),
  automatic_actions: z.boolean(),
});
export type AdmissionWorkRow = z.infer<typeof admissionWorkRowSchema>;

export const lockedAdmissionTrialSchema = z.object({
  trial_id: z.string(),
  attempt: z.coerce.number().int(),
  scenario_index: z.coerce.number().int().nonnegative(),
  agent_index: z.coerce.number().int().nonnegative(),
  repetition: z.coerce.number().int().positive(),
});
export const lockedAdmissionTrialsSchema = z.array(lockedAdmissionTrialSchema);
export type LockedAdmissionTrial = z.infer<typeof lockedAdmissionTrialSchema>;

export const admissionSelectionCountsSchema = z.object({
  selected: z.coerce.number().int().nonnegative(),
  valid: z.coerce.number().int().nonnegative(),
});

export const reviewSourceStateSchema = z
  .object({ path: z.string().min(1).max(4096), sha256: sha256Schema })
  .strict();
export const reviewSourceStateRowSchema = z.object({
  trial_id: z.string(),
  attempt: z.coerce.number().int(),
  source_state: reviewSourceStateSchema.nullable(),
});
export const reviewSourceStateRowsSchema = z.array(reviewSourceStateRowSchema);

/** A driver error's stable SQLSTATE code, e.g. Postgres unique_violation 23505. */
export const postgresErrorSchema = z.object({ code: z.string() });
