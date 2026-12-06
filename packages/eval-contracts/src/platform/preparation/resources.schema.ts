import { z } from 'zod';
import { supervisorIdentitySchema } from '../worker.schema.ts';
import { sha256Schema } from '../inputs.schema.ts';
import { preparationOptionsSchema } from './owner.schema.ts';

export const preparationResourceIntentSchema = z
  .object({
    schema_version: z.literal(1),
    preparation: preparationOptionsSchema,
    unit: z.string().regex(/^malmprep[a-f0-9]{32}e[1-9][0-9]*\.slice$/u),
    controller: supervisorIdentitySchema,
  })
  .strict();
export const preparationResourceActiveSchema = z
  .object({
    schema_version: z.literal(1),
    intent_sha256: sha256Schema,
    unit: preparationResourceIntentSchema.shape.unit,
    boot_id: z.uuid(),
    active_enter_usec: z.string().regex(/^[1-9][0-9]*$/u),
    cgroup_inode: z.string().regex(/^[1-9][0-9]*$/u),
    cgroup: z.string().regex(/^\/malmprep[a-f0-9]{32}e[1-9][0-9]*\.slice$/u),
  })
  .strict();
export const preparationResourceCreateIssuedSchema = z
  .object({
    schema_version: z.literal(1),
    protocol: z.literal('prepare_slice_create_v2'),
    intent_sha256: sha256Schema,
    boot_id: z.uuid(),
    unit_absent_before: z.literal(true),
    issued_at: z.iso.datetime(),
  })
  .strict();
export const preparationResourceStopIntentSchema = z
  .object({
    schema_version: z.literal(1),
    active_sha256: sha256Schema,
    unit: preparationResourceIntentSchema.shape.unit,
    boot_id: z.uuid(),
    active_enter_usec: preparationResourceActiveSchema.shape.active_enter_usec,
    cgroup_inode: preparationResourceActiveSchema.shape.cgroup_inode,
    empty_before_stop: z.literal(true),
    observed_at: z.iso.datetime(),
  })
  .strict();
export const preparationResourceStoppedSchema = preparationResourceStopIntentSchema
  .extend({ unit_stopped: z.literal(true) })
  .strict();

export const preparationDrainedSchema = z
  .object({
    schema_version: z.literal(1),
    preparation_sha256: sha256Schema,
    resource_active_sha256: sha256Schema,
    fence_sha256: sha256Schema,
    controller: supervisorIdentitySchema,
    removed_sha256: z.array(sha256Schema).max(128),
    create_not_issued: z.array(z.uuid()).max(128),
    child_operations_settled: z.literal(true),
    node_scope_requires_stop: z.literal(true),
  })
  .strict();
export const preparationFinishedSchema = z
  .object({
    schema_version: z.literal(1),
    preparation_sha256: sha256Schema,
    drained_sha256: sha256Schema,
    stopped_sha256: sha256Schema,
    operations: z.number().int().min(0).max(128),
  })
  .strict();

/**
 * What a pod-mode coordinator can honestly report about itself. It has no
 * systemd slice, drain or stop receipt; the controller's UID-checked deletion is
 * the stop proof. The pod reports its refusal, and the controller adds the exit
 * it observed when it records the terminal result.
 */
export const preparationPodFinishedSchema = z
  .object({
    schema_version: z.literal(1),
    preparation_sha256: sha256Schema,
    exit_code: z.number().int().nullable(),
    refusal_code: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Z0-9_]+$/u)
      .optional(),
    message: z.string().min(1).max(1024).optional(),
  })
  .strict();

/** A prepared image's stop receipt: the coordinator's honest report, tagged `pod`. */
export const preparationPodStoppedSchema = preparationPodFinishedSchema
  .extend({ kind: z.literal('pod') })
  .strict();
