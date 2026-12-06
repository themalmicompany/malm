import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import { hostedEvalConfigSchema } from './evaluation.schema.ts';
import {
  executionResourcesSchema,
  trialSelectionSchema,
  workRequestSchema,
} from './execution.schema.ts';
import { inputReferenceSchema, sha256Schema } from './inputs.schema.ts';
import { preparedEvalCandidateSchema } from '../preparation/prepared-eval-candidate.schema.ts';

export const workerScopeSchema = z
  .object({
    execution_id: resourceIdSchema,
    request_id: resourceIdSchema,
    owner_epoch: z.number().int().positive(),
  })
  .strict();
export const supervisorIdentitySchema = z
  .object({
    boot_id: z.uuid(),
    pid: z.number().int().positive(),
    start_ticks: z.string().regex(/^[0-9]+$/u),
  })
  .strict();
export const workerAcceptSchema = workerScopeSchema
  .extend({ start_intent_hash: sha256Schema, supervisor: supervisorIdentitySchema })
  .strict();
export const workerAssignmentSchema = z
  .object({
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    execution_id: resourceIdSchema,
    worker_id: resourceIdSchema,
    owner_epoch: z.number().int().positive(),
    lease_expires_at: z.iso.datetime(),
    config: hostedEvalConfigSchema,
    input_manifest: inputReferenceSchema,
    selected_trials: z.array(trialSelectionSchema).min(1),
    resources: executionResourcesSchema,
    work_request: workRequestSchema,
    cancel_requested: z.boolean(),
    preparation: preparedEvalCandidateSchema.nullable(),
    acceptance: workerAcceptSchema.nullable().optional(),
    cancel_requested_at: z.iso.datetime().nullable().optional(),
  })
  .strict();
export const workerStopProofSchema = workerScopeSchema
  .extend({
    sequence: z.number().int().positive(),
    sha256: sha256Schema,
    boot_id: z.uuid(),
    prepare_unit: z.string().max(100),
    task_unit: z.string().max(100),
    containers_stopped: z.literal(true),
    observed_container_ids: z.array(z.string().regex(/^[a-f0-9]{12,64}$/u)).max(128),
    observed_at: z.iso.datetime(),
  })
  .strict();
export const workerUnacceptedProofSchema = workerScopeSchema
  .extend({
    kind: z.literal('unaccepted_cancel'),
    worker_id: resourceIdSchema,
    release_hash: sha256Schema,
    supervisor: supervisorIdentitySchema,
    launch_forbidden: z.literal(true),
    prepare_never_requested: z.literal(true),
    task_never_requested: z.literal(true),
    prepare_unit: z.string().max(100),
    task_unit: z.string().max(100),
    containers_stopped: z.literal(true),
    observed_container_ids: z.array(z.string().regex(/^[a-f0-9]{12,64}$/u)).length(0),
    observed_at: z.iso.datetime(),
  })
  .strict();
