import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import { sha256Schema } from '../inputs.schema.ts';
import { trialRecordSchema } from '../../execution/trial-record.schema.ts';

export const executionRuntimeSchema = z.enum(['docker_v1', 'kubernetes_v1']);
export const controllerScopeSchema = z
  .object({
    org_id: resourceIdSchema,
    execution_id: resourceIdSchema,
    trial_id: trialRecordSchema.shape.trial_id,
    attempt: z.number().int().positive().max(2147483647),
    request_id: resourceIdSchema,
    controller_id: z.uuid(),
    controller_epoch: z.number().int().positive().max(2147483647),
  })
  .strict();
export type ControllerScope = z.infer<typeof controllerScopeSchema>;
export const controllerClaimSchema = controllerScopeSchema.omit({ controller_epoch: true });

export const trialLaunchIntentSchema = z
  .object({
    protocol: z.literal('kubernetes_attempt_v1'),
    intent_id: z.uuid(),
    pod_name: z.string().regex(/^trial-[a-f0-9]{32}$/),
    namespace: z.string().regex(/^malm-[a-z0-9-]{1,40}$/),
    image: z
      .string()
      .max(1024)
      .regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/),
    artifact_sha256: sha256Schema,
    pod_spec_sha256: sha256Schema,
    created_at: z.iso.datetime(),
  })
  .strict();
export type TrialLaunchIntent = z.infer<typeof trialLaunchIntentSchema>;

export const trialPodIdentitySchema = z
  .object({
    namespace: trialLaunchIntentSchema.shape.namespace,
    name: trialLaunchIntentSchema.shape.pod_name,
    uid: z.string().min(1).max(128),
    disk_uid: z.string().min(1).max(128),
    volume_uid: z.string().min(1).max(128).optional(),
    volume_name: z.string().min(1).max(253).optional(),
    node_name: z.string().min(1).max(253).optional(),
    node_uid: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine(
    (identity) => Boolean(identity.node_name) === Boolean(identity.node_uid),
    'A recorded node binding requires both its name and UID.',
  );
export const trialRetentionStateSchema = z.enum([
  'none',
  'reserved',
  'held',
  'captured',
  'released',
  'lost',
]);
export type TrialRetentionState = z.infer<typeof trialRetentionStateSchema>;
