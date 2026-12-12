import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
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

/** The sandbox kind Malm builds and runs in its own cluster. */
export const kubernetesSandboxKind = 'kubernetes';
/** A sandbox provider's kind, `kubernetes` included. */
export const sandboxKindSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u);
/** Every sandbox carries its launch intent's id under this label, so recovery can find it. */
export const sandboxIntentLabel = 'malm.io/intent';
const sandboxLabelsSchema = z.record(z.string().min(1).max(253), z.string().max(63));

/**
 * A sandbox the controller is about to create, recorded before any provider call. Only the
 * adapter for `kind` reads `spec`.
 */
export const sandboxIntentSchema = z
  .object({
    kind: sandboxKindSchema,
    name: z.string().min(1).max(253),
    labels: sandboxLabelsSchema,
    created_at: z.iso.datetime(),
    spec: z.json(),
  })
  .strict();
export type SandboxIntent = z.infer<typeof sandboxIntentSchema>;

/** A created sandbox. `id` is the provider's identity for it; only its adapter reads `detail`. */
export const sandboxSchema = z
  .object({
    kind: sandboxKindSchema,
    id: z.string().min(1).max(256),
    labels: sandboxLabelsSchema,
    detail: z.json(),
  })
  .strict();
export type Sandbox = z.infer<typeof sandboxSchema>;

/** An adapter's proof that a sandbox stopped, was released or never existed. */
export const sandboxProofSchema = z
  .object({ kind: sandboxKindSchema, observed_at: z.iso.datetime(), detail: z.json() })
  .strict();
export type SandboxProof = z.infer<typeof sandboxProofSchema>;

export const trialRetentionStateSchema = z.enum([
  'none',
  'reserved',
  'held',
  'captured',
  'released',
  'lost',
]);
export type TrialRetentionState = z.infer<typeof trialRetentionStateSchema>;
