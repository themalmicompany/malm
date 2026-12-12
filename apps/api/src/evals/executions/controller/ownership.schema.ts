import { z } from 'zod';

export const controllerCapacitySchema = z.object({
  execution_capacity: z.coerce.number().int().positive(),
  execution_held: z.coerce.number().int().nonnegative(),
});
import {
  controllerScopeSchema,
  executionStatusSchema,
  sandboxIntentSchema,
  sandboxSchema,
  trialRetentionStateSchema,
  checkpointReferenceSchema,
  sandboxProofSchema,
} from '@malm/eval-contracts';
import { trialCaptureStateSchema } from './capture/trial-capture.schema.ts';

export const controllerGateRowSchema = z.object({ live: z.boolean() });
export const controllerInterruptionSchema = z
  .object({
    protocol: z.literal('controller_interrupted_runtime_v1'),
    scope: controllerScopeSchema,
    proof: sandboxProofSchema,
  })
  .strict();
export const controllerAttemptRowSchema = z.object({
  controller_id: controllerScopeSchema.shape.controller_id.nullable(),
  controller_epoch: z.number().int().nonnegative(),
  controller_lease_expires_at: z.coerce.date().nullable(),
  lease_live: z.boolean(),
  status: executionStatusSchema,
  released_at: z.coerce.date().nullable(),
  launch_intent: sandboxIntentSchema.nullable(),
  task_may_have_started: z.boolean(),
  sandbox: sandboxSchema.nullable(),
  retention_state: trialRetentionStateSchema,
  capture: trialCaptureStateSchema.nullable(),
  checkpoint: checkpointReferenceSchema.nullable(),
  safe_failure: z.json().nullable(),
});
