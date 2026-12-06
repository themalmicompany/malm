import { z } from 'zod';
import { executionResourcesSchema } from '../execution.schema.ts';
import { sha256Schema } from '../inputs.schema.ts';
import { supervisorIdentitySchema } from '../worker.schema.ts';
import {
  taskEnforcementSchema,
  validateTaskEnforcement,
} from '../task-admission/resources/profile.schema.ts';

export const unitSchema = z
  .string()
  .regex(/^malm-(prepare|task)-([a-f0-9-]{36})-([1-9][0-9]*)\.scope$/u);
export const scopedLaunchIntentSchema = z
  .object({
    schema_version: z.literal(1),
    unit: unitSchema,
    entry: z.string().startsWith('/').max(4096),
    entry_sha256: sha256Schema,
    payload_sha256: sha256Schema,
    environment_sha256: sha256Schema,
    resources: executionResourcesSchema,
    preparation_protocol: z.literal('owner_before_work_v1').optional(),
    task_binding_sha256: sha256Schema.optional(),
    task_enforcement: taskEnforcementSchema.optional(),
    parent_slice: z
      .string()
      .regex(/^malmprep[a-f0-9]{32}e[1-9][0-9]*\.slice$/u)
      .optional(),
    controller: supervisorIdentitySchema,
    created_at: z.iso.datetime(),
  })
  .strict()
  .superRefine((intent, context) => {
    if (!intent.task_enforcement) {
      return;
    }
    try {
      if (
        !intent.unit.startsWith('malm-task-') ||
        !intent.task_binding_sha256 ||
        intent.parent_slice ||
        intent.preparation_protocol
      ) {
        throw new Error('Task enforcement requires a bound task scope.');
      }
      validateTaskEnforcement(intent.task_enforcement, intent.resources);
    } catch {
      context.addIssue({
        code: 'custom',
        path: ['task_enforcement'],
        message: 'Invalid task resource enforcement.',
      });
    }
  });
export const scopedLauncherSchema = z
  .object({
    schema_version: z.literal(1),
    intent_sha256: sha256Schema,
    identity: supervisorIdentitySchema,
    recorded_at: z.iso.datetime(),
  })
  .strict();
export const scopedAuthorizationSchema = z
  .object({
    schema_version: z.literal(1),
    intent_sha256: sha256Schema,
    launcher_sha256: sha256Schema,
    scope_sha256: sha256Schema.optional(),
    start_authority: z.literal('may_have_started'),
    authorized_at: z.iso.datetime(),
  })
  .strict();
export const scopedLaunchScopeSchema = z
  .object({
    schema_version: z.literal(1),
    intent_sha256: sha256Schema,
    launcher_sha256: sha256Schema,
    unit: unitSchema,
    boot_id: z.uuid(),
    cgroup: z.string().startsWith('/').max(1024),
    active_enter_usec: z.string().regex(/^[1-9][0-9]*$/u),
    cgroup_inode: z.string().regex(/^[1-9][0-9]*$/u),
    observed_at: z.iso.datetime(),
  })
  .strict();
export const scopedLaunchOutcomeSchema = z
  .object({
    schema_version: z.literal(1),
    intent_sha256: sha256Schema,
    launcher_sha256: sha256Schema.nullable(),
    authorization_sha256: sha256Schema.nullable(),
    start_authority: z.enum(['not_authorized', 'may_have_started']),
    exit_code: z.number().int().nullable(),
    launcher_closed: z.boolean(),
    scope_observed: z.boolean(),
    scope_stopped: z.boolean(),
    failure_reason: z.string().max(120).nullable(),
    completed_at: z.iso.datetime(),
  })
  .strict();

export const scopedRecoveryStopIntentSchema = z
  .object({
    schema_version: z.literal(1),
    intent_sha256: sha256Schema,
    launcher_sha256: sha256Schema,
    scope_sha256: sha256Schema,
    authorization_sha256: sha256Schema.nullable(),
    unit: unitSchema,
    boot_id: z.uuid(),
    cgroup: z.string().startsWith('/').max(1024),
    active_enter_usec: z.string().regex(/^[1-9][0-9]*$/u),
    cgroup_inode: z.string().regex(/^[1-9][0-9]*$/u),
    observer: supervisorIdentitySchema,
    observed_at: z.iso.datetime(),
  })
  .strict();
export const scopedRecoveryStoppedSchema = z
  .object({
    schema_version: z.literal(1),
    stop_intent_sha256: sha256Schema,
    launcher_dead: z.literal(true),
    scope_stopped: z.literal(true),
    cgroup_empty: z.literal(true),
    observed_at: z.iso.datetime(),
  })
  .strict();
