import { preparationBeforeLaunchObservationSchema } from '../preparation/image.schema.ts';
import { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { sha256Schema, checkpointReferenceSchema } from '../inputs.schema.ts';
import { executionResourcesSchema } from '../execution.schema.ts';
import {
  controllerChildPodHostSchema,
  controllerPreparationPodAbsentHostSchema,
  controllerPreparationPodHostSchema,
  controllerSystemdHostSchema,
} from './runtime-host.schema.ts';
import {
  preparationFinishedSchema,
  preparationPodFinishedSchema,
  preparationPodStoppedSchema,
} from '../preparation/resources.schema.ts';
import { preparationTimeoutSeconds } from '../preparation/owner.schema.ts';
import { controllerFailureCauseSchema } from './failure.schema.ts';

export const controllerPreparationResources = Object.freeze({
  concurrency: 1,
  cpu_millis: 1000,
  // npm install of a plugin peaks near 0.6 GiB beside rootless BuildKit; 1792 MiB was OOM-killed.
  memory_mib: 3072,
  // Not an allowance: pods get no disk limit and admission reserves none of it.
  // This only stops a package that expands without end.
  disk_mib: 65536,
  pids: 256,
  timeout_seconds: preparationTimeoutSeconds,
});

export const controllerActionClaimSchema = z
  .object({
    org_id: z.uuid(),
    evaluation_id: z.uuid(),
    execution_id: z.uuid(),
    request_id: z.uuid(),
    controller_id: z.uuid(),
    action_revision: z.number().int().positive().max(2147483647),
  })
  .strict();

const controllerPreparationSystemdHostSchema = controllerSystemdHostSchema
  .extend({
    unit: z.string().regex(/^malm-preparation-[a-f0-9]{32}$/u),
    group: z.string().startsWith('/system.slice/malm-preparation-'),
  })
  .strict();

/** The host proof a preparation closure may carry, including a no-start absence. */
export const controllerPreparationHostSchema = z.union([
  controllerPreparationSystemdHostSchema,
  controllerPreparationPodHostSchema,
  controllerPreparationPodAbsentHostSchema,
]);

/**
 * A systemd stop carries the drained/stopped receipt; a pod stop carries only the
 * coordinator's honest exit and refusal, because the UID-checked deletion in
 * `host` is the stop evidence.
 */
export const controllerPreparationStopSchema = z.union([
  z
    .object({
      protocol: z.literal('controller_preparation_stop_v1'),
      scope: controllerActionClaimSchema,
      host: controllerPreparationSystemdHostSchema,
      preparation: preparationFinishedSchema,
    })
    .strict(),
  z
    .object({
      protocol: z.literal('controller_preparation_stop_v1'),
      scope: controllerActionClaimSchema,
      host: controllerPreparationPodHostSchema,
      // A failure carries the untagged pod report; a commit carries the pod
      // variant of the prepared image's stop receipt.
      preparation: z.union([preparationPodFinishedSchema, preparationPodStoppedSchema]),
    })
    .strict(),
]);

export const controllerPreparationNoStartSchema = z
  .object({
    protocol: z.literal('controller_preparation_no_start_v1'),
    scope: controllerActionClaimSchema,
    host: controllerPreparationHostSchema,
    launch: z.literal('not_requested'),
    preparation_resources_absent: z.literal(true),
  })
  .strict();

export const controllerPreparationBeforeLaunchSchema = z
  .object({
    protocol: z.literal('controller_preparation_before_launch_v1'),
    scope: controllerActionClaimSchema,
    host: controllerPreparationHostSchema,
    artifact_sha256: sha256Schema,
    request_sha256: sha256Schema,
    preparation: preparationBeforeLaunchObservationSchema,
  })
  .strict();

export const controllerPreparationClosureSchema = z.union([
  controllerPreparationStopSchema,
  controllerPreparationNoStartSchema,
  controllerPreparationBeforeLaunchSchema,
]);

export const controllerSavedStopSchema = z
  .object({
    protocol: z.literal('controller_saved_stop_v1'),
    scope: controllerActionClaimSchema,
    host: z.union([
      controllerSystemdHostSchema.extend({
        unit: z.string().regex(/^malm-saved-grade-[a-f0-9]{32}$/u),
        group: z.string().startsWith('/system.slice/malm-saved-grade-'),
      }),
      controllerChildPodHostSchema.extend({
        unit: z.string().regex(/^malm-saved-grade-[a-f0-9]{32}$/u),
      }),
    ]),
  })
  .strict();

export const controllerReportCursorSchema = z
  .object({
    before_ordinal: z.number().int().nonnegative(),
    head: checkpointReferenceSchema.nullable(),
    final_checkpoint: checkpointReferenceSchema.nullable(),
    entries: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    operations: z.number().int().nonnegative(),
    inflight: z
      .object({
        kind: z.enum(['page', 'manifest']),
        checkpoint: checkpointReferenceSchema,
        next_ordinal: z.number().int().nonnegative(),
        entries: z.number().int().nonnegative().max(100),
      })
      .strict()
      .nullable(),
  })
  .strict();

export const controllerExecutionActionSchema = z
  .object({
    protocol: z.literal('controller_execution_action_v1'),
    scope: controllerActionClaimSchema,
    phase: z.enum(['preparation', 'trials', 'saved', 'report']),
    state: z.enum(['claimed', 'requested', 'finished', 'unknown']),
    artifact_sha256: sha256Schema,
    request_sha256: sha256Schema.optional(),
    stop_proof: z.union([controllerPreparationClosureSchema, controllerSavedStopSchema]).optional(),
    failure: z
      .enum([
        'preparation_failed',
        'preparation_cancelled',
        'saved_failed',
        'saved_cancelled',
        'report_evidence_unavailable',
        'release_replaced',
      ])
      .optional(),
    /** Why the work failed, in words the user can act on; set with `preparation_failed` or `release_replaced`. */
    failure_cause: controllerFailureCauseSchema.optional(),
    saved: z.object({ active: z.boolean() }).strict().optional(),
    automatic_trial_id: z.string().min(1).max(120).optional(),
    report: controllerReportCursorSchema.optional(),
    resources: executionResourcesSchema,
    lease_expires_at: z.iso.datetime(),
  })
  .strict();

/**
 * A saved action's identity is its immutable scope; an automatic review also binds its
 * trial so sibling reviews of one execution get distinct units and state directories.
 */
export const controllerSavedIdentity = (
  action: Pick<z.infer<typeof controllerExecutionActionSchema>, 'scope' | 'automatic_trial_id'>,
) => {
  const hash = canonicalJson(
    toJsonValue(
      action.automatic_trial_id
        ? { scope: action.scope, automatic_trial_id: action.automatic_trial_id }
        : action.scope,
    ),
  ).hash.slice(0, 32);
  return { id: hash, unit: 'malm-saved-grade-' + hash };
};
