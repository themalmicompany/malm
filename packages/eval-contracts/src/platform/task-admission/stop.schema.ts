import { z } from 'zod';
import { workerScopeSchema, supervisorIdentitySchema } from '../worker.schema.ts';
import { resourceIdSchema, canonicalJson, toJsonValue } from '@malm/contracts';
import { sha256Schema } from '../inputs.schema.ts';
import { workerPreparationExpectedSchema } from '../preparation/stop.schema.ts';
import { workerPreparationClosureSchema } from '../preparation/closure/closure.schema.ts';
import {
  scopedLaunchIntentSchema,
  scopedLauncherSchema,
  scopedLaunchScopeSchema,
  scopedAuthorizationSchema,
  scopedLaunchOutcomeSchema,
  scopedRecoveryStopIntentSchema,
  scopedRecoveryStoppedSchema,
} from '../preparation/launch.schema.ts';
import { workerTaskBindingSchema } from './binding.schema.ts';

export const workerTaskLaunchSchema = z
  .object({
    intent: scopedLaunchIntentSchema,
    launcher: scopedLauncherSchema.nullable(),
    scope: scopedLaunchScopeSchema.nullable(),
    authorized: scopedAuthorizationSchema.nullable(),
    outcome: scopedLaunchOutcomeSchema.nullable(),
  })
  .strict();

export const workerTaskAdmissionStopSchema = workerScopeSchema
  .extend({
    schema_version: z.literal(1),
    launch_protocol: z.literal('controller_task_admission_v1'),
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    worker_id: resourceIdSchema,
    release_hash: sha256Schema,
    acceptance_sha256: sha256Schema,
    supervisor: supervisorIdentitySchema,
    launch_forbidden: z.literal(true),
    task_requested: z.literal(true),
    task_entry_requested: z.boolean(),
    boundary: z.enum(['launch_not_issued', 'gate_not_authorized', 'execution_record_absent']),
    prepare_unit: z.string().max(100),
    task_unit: z.string().max(100),
    preparation_closure: workerPreparationClosureSchema,
    launch: workerTaskLaunchSchema.nullable(),
    journal_text: z.string().max(16384).nullable(),
    native_directory: z.enum(['absent', 'initializing']),
    initialization_paths: z.array(z.enum(['execution', 'evidence', 'evidence/harbor'])).max(3),
    node_stop: z
      .object({
        kind: z.enum(['recorded_outcome', 'recovered_scope_stop']),
        launch_sha256: sha256Schema,
        recovery_intent: scopedRecoveryStopIntentSchema.nullable(),
        recovery_stopped: scopedRecoveryStoppedSchema.nullable(),
        supervisor: supervisorIdentitySchema,
        observed_at: z.iso.datetime(),
      })
      .strict()
      .nullable(),
    containers_stopped: z.literal(true),
    observed_container_ids: z.array(z.string().regex(/^[a-f0-9]{12,64}$/u)).max(128),
    observed_at: z.iso.datetime(),
  })
  .strict()
  .superRefine((value, context) => {
    if (canonicalJson(toJsonValue(value)).bytes.byteLength > 524288) {
      context.addIssue({ code: 'custom', message: 'Task admission metadata exceeds its bound.' });
    }
  });

export const workerTaskAdmissionExpectedSchema = z
  .object({
    ...workerPreparationExpectedSchema.shape,
    preparation_sha256: sha256Schema,
    selected_trials: workerTaskBindingSchema.shape.selected_trials,
  })
  .strict();
