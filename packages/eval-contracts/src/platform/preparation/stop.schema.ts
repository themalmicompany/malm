import { z } from 'zod';
import { workerScopeSchema, supervisorIdentitySchema } from '../worker.schema.ts';
import { resourceIdSchema, canonicalJson, toJsonValue } from '@malm/contracts';
import { hostedEvalConfigSchema } from '../evaluation.schema.ts';
import { executionResourcesSchema } from '../execution.schema.ts';
import { sha256Schema } from '../inputs.schema.ts';
import { preparedEvalCandidateSchema } from '../../preparation/prepared-eval-candidate.schema.ts';

import { preparationOptionsSchema, workerPreparationRequestSchema } from './owner.schema.ts';
import {
  preparationResourceIntentSchema,
  preparationResourceActiveSchema,
  preparationResourceStopIntentSchema,
  preparationResourceStoppedSchema,
  preparationDrainedSchema,
  preparationFinishedSchema,
} from './resources.schema.ts';
import {
  scopedLaunchIntentSchema,
  scopedLauncherSchema,
  scopedAuthorizationSchema,
  scopedLaunchOutcomeSchema,
  scopedLaunchScopeSchema,
} from './launch.schema.ts';
import {
  containerIntentSchema,
  containerIssuedSchema,
  containerCreatedSchema,
  containerRunningSchema,
  containerAuthorizedSchema,
  containerRemovedSchema,
  containerFenceSchema,
  containerIdentitySchema,
} from './containers.schema.ts';
import { workerPreparationInitStopSchema } from './init-stop.schema.ts';
import { workerPreparationBeforeOwnerStopSchema } from './before-owner/stop.schema.ts';
import { scratchClosureSchema } from './scratch/scratch.schema.ts';

export const workerPreparationOperationSchema = z
  .object({
    operation_id: z.uuid(),
    intent: containerIntentSchema,
    create_issued: containerIssuedSchema.nullable(),
    created: containerCreatedSchema.nullable(),
    running: containerRunningSchema.nullable(),
    authorized: containerAuthorizedSchema.nullable(),
    removed: containerRemovedSchema.nullable(),
    scratch: scratchClosureSchema.optional(),
  })
  .strict();
export const workerPreparationStartedStopSchema = workerScopeSchema
  .extend({
    schema_version: z.literal(1),
    launch_protocol: z.literal('controller_after_prepare_v1'),
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    worker_id: resourceIdSchema,
    release_hash: sha256Schema,
    acceptance_sha256: sha256Schema,
    supervisor: supervisorIdentitySchema,
    launch_forbidden: z.literal(true),
    task_never_requested: z.literal(true),
    prepare_unit: z.string().max(100),
    task_unit: z.string().max(100),
    preparation: preparationOptionsSchema,
    candidate: preparedEvalCandidateSchema.nullable(),
    pinned_preparation: preparedEvalCandidateSchema.nullable(),
    launch: z
      .object({
        intent: scopedLaunchIntentSchema,
        launcher: scopedLauncherSchema,
        scope: scopedLaunchScopeSchema.optional(),
        authorized: scopedAuthorizationSchema,
        outcome: scopedLaunchOutcomeSchema.nullable(),
      })
      .strict(),
    node_stop: z
      .object({
        kind: z.enum(['supervisor_outcome', 'child_drained', 'recovered_parent_stop']),
        launch_sha256: sha256Schema,
        finished_sha256: sha256Schema,
        supervisor: supervisorIdentitySchema,
        observed_at: z.iso.datetime(),
      })
      .strict(),
    resource: z
      .object({
        intent: preparationResourceIntentSchema,
        active: preparationResourceActiveSchema,
        drained: preparationDrainedSchema,
        stop_intent: preparationResourceStopIntentSchema,
        stopped: preparationResourceStoppedSchema,
        finished: preparationFinishedSchema,
        fence: containerFenceSchema,
      })
      .strict(),
    operations: z.array(workerPreparationOperationSchema).max(128),
    containers_stopped: z.literal(true),
    observed_container_ids: z.array(containerIdentitySchema).max(128),
    observed_at: z.iso.datetime(),
  })
  .strict()
  .superRefine((value, context) => {
    if (canonicalJson(toJsonValue(value)).bytes.byteLength > 262144) {
      context.addIssue({ code: 'custom', message: 'Preparation stop metadata exceeds its bound.' });
    }
  });
export const workerPreparationStopSchema = z.union([
  workerPreparationStartedStopSchema,
  workerPreparationInitStopSchema,
  workerPreparationBeforeOwnerStopSchema,
]);
export const workerPreparationExpectedSchema = workerScopeSchema
  .extend({
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    worker_id: resourceIdSchema,
    release_hash: sha256Schema,
    config_sha256: sha256Schema,
    input_sha256: sha256Schema,
    acceptance_sha256: sha256Schema,
    preparation_sha256: sha256Schema.nullable(),
    resources: executionResourcesSchema,
    config: hostedEvalConfigSchema,
    frozen_baseline: workerPreparationRequestSchema.shape.frozen_baseline,
    accepted_supervisor: supervisorIdentitySchema,
  })
  .strict();
export const workerPreparationDiagnosticSchema = z
  .object({
    schema_version: z.literal(1),
    process: z
      .object({
        exit_code: z.number().int().nullable(),
        failure_reason: z.string().max(120).nullable(),
        stdout: z.string().max(16384),
        stderr: z.string().max(16384),
        output_truncated: z.boolean(),
      })
      .strict()
      .nullable(),
    containers: z
      .array(
        z
          .object({
            operation_id: z.uuid(),
            log_sha256: sha256Schema,
            text: z.string().max(4096),
            truncated: z.boolean(),
          })
          .strict(),
      )
      .max(128),
  })
  .strict()
  .superRefine((value, context) => {
    if (canonicalJson(toJsonValue(value)).bytes.byteLength > 65536) {
      context.addIssue({ code: 'custom', message: 'Preparation diagnostics exceed their bound.' });
    }
  });
