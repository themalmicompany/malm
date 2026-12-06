import { z } from 'zod';
import { workerScopeSchema, supervisorIdentitySchema } from '../worker.schema.ts';
import { resourceIdSchema } from '@malm/contracts';
import { sha256Schema } from '../inputs.schema.ts';
import { preparationOptionsSchema } from './owner.schema.ts';
import {
  preparationResourceIntentSchema,
  preparationResourceCreateIssuedSchema,
  preparationResourceActiveSchema,
  preparationResourceStopIntentSchema,
  preparationResourceStoppedSchema,
} from './resources.schema.ts';

export const workerPreparationInitStopSchema = workerScopeSchema
  .extend({
    schema_version: z.literal(1),
    launch_protocol: z.literal('controller_prepare_initialization_v2'),
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    worker_id: resourceIdSchema,
    release_hash: sha256Schema,
    acceptance_sha256: sha256Schema,
    supervisor: supervisorIdentitySchema,
    launch_forbidden: z.literal(true),
    prepare_entry_never_requested: z.literal(true),
    task_never_requested: z.literal(true),
    prepare_unit: z.string().max(100),
    task_unit: z.string().max(100),
    preparation: preparationOptionsSchema,
    candidate: z.null(),
    pinned_preparation: z.null(),
    launch: z.null(),
    resource: z.null(),
    initialization: z
      .object({
        intent: preparationResourceIntentSchema.nullable(),
        issued: preparationResourceCreateIssuedSchema.nullable(),
        active: preparationResourceActiveSchema.nullable(),
        stop_intent: preparationResourceStopIntentSchema.nullable(),
        stopped: preparationResourceStoppedSchema.nullable(),
      })
      .strict(),
    node_stop: z
      .object({
        kind: z.literal('entry_not_requested'),
        supervisor: supervisorIdentitySchema,
        observed_at: z.iso.datetime(),
      })
      .strict(),
    operations: z.array(z.never()).length(0),
    containers_stopped: z.literal(true),
    observed_container_ids: z.array(z.never()).length(0),
    observed_at: z.iso.datetime(),
  })
  .strict();
