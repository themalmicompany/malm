import { z } from 'zod';
import { sha256Schema } from '../../inputs.schema.ts';
import { supervisorIdentitySchema } from '../../worker.schema.ts';
import { workerPreparationInitStopSchema } from '../init-stop.schema.ts';
import {
  scopedLaunchIntentSchema,
  scopedLauncherSchema,
  scopedLaunchScopeSchema,
  scopedAuthorizationSchema,
  scopedLaunchOutcomeSchema,
  scopedRecoveryStopIntentSchema,
  scopedRecoveryStoppedSchema,
} from '../launch.schema.ts';

export const workerPreparationBeforeOwnerStopSchema = z
  .object({
    ...workerPreparationInitStopSchema.shape,
    launch_protocol: z.literal('controller_prepare_before_owner_v3'),
    prepare_entry_never_requested: z.literal(false),
    boundary: z.enum(['gate_not_authorized', 'owner_barrier_absent']),
    owner_absent: z.literal(true),
    preparation_directory: z.enum(['absent', 'empty']),
    launch: z
      .object({
        intent: scopedLaunchIntentSchema.safeExtend({
          preparation_protocol: z.literal('owner_before_work_v1'),
        }),
        launcher: scopedLauncherSchema,
        scope: scopedLaunchScopeSchema,
        authorized: scopedAuthorizationSchema.nullable(),
        outcome: scopedLaunchOutcomeSchema.nullable(),
      })
      .strict(),
    initialization: workerPreparationInitStopSchema.shape.initialization.extend({
      intent: workerPreparationInitStopSchema.shape.initialization.shape.intent.unwrap(),
      issued: workerPreparationInitStopSchema.shape.initialization.shape.issued.unwrap(),
      active: workerPreparationInitStopSchema.shape.initialization.shape.active.unwrap(),
      stop_intent: workerPreparationInitStopSchema.shape.initialization.shape.stop_intent.unwrap(),
      stopped: workerPreparationInitStopSchema.shape.initialization.shape.stopped.unwrap(),
    }),
    node_stop: z
      .object({
        kind: z.enum(['recorded_outcome', 'recovered_scope_stop']),
        launch_sha256: sha256Schema,
        initialization_sha256: sha256Schema,
        recovery_intent: scopedRecoveryStopIntentSchema.nullable(),
        recovery_stopped: scopedRecoveryStoppedSchema.nullable(),
        supervisor: supervisorIdentitySchema,
        observed_at: z.iso.datetime(),
      })
      .strict(),
  })
  .strict();
