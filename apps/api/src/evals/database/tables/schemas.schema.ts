import { z } from 'zod';
import { connectionOriginSchema } from '@malm/contracts';
import type { executionStatusSchema } from '@malm/eval-contracts';
import {
  kubernetesStopProofSchema,
  controllerNoStartProofSchema,
  controllerTrialExecutionFailureSchema,
  trialSelectionManifestSchema,
  trialSelectionSchema,
} from '@malm/eval-contracts';
import { controllerInterruptionSchema } from '../../executions/controller/ownership.schema.ts';

export type ExecutionStatus = z.infer<typeof executionStatusSchema>;

export const organizationStatusSchema = z.enum(['active', 'suspended']);
export type OrganizationStatus = z.infer<typeof organizationStatusSchema>;

/**
 * The element type of `connections.destinations`: one exact HTTPS origin the
 * credential may be sent to, reusing the API's own origin schema.
 */
export const connectionDestinationsSchema = z.array(connectionOriginSchema).min(1).max(16);
export const connectionKindSchema = z.enum(['static', 'oauth2']);
export type ConnectionKind = z.infer<typeof connectionKindSchema>;
export const connectionStatusSchema = z.enum(['active', 'disabled', 'retired']);
export type ConnectionStatus = z.infer<typeof connectionStatusSchema>;
export const connectionCheckStatusSchema = z.enum([
  'not-checked',
  'authorized',
  'reconnect-required',
  'unavailable',
]);
export type ConnectionCheckStatus = z.infer<typeof connectionCheckStatusSchema>;

export const actorKindSchema = z.enum(['api-key', 'user']);
export type ActorKind = z.infer<typeof actorKindSchema>;

export const publicationSubjectKindSchema = z.enum(['evaluation', 'execution']);
export type PublicationSubjectKind = z.infer<typeof publicationSubjectKindSchema>;
export const publicationVisibilitySchema = z.enum(['private', 'public']);
export type PublicationVisibility = z.infer<typeof publicationVisibilitySchema>;

export const executionRequestKindSchema = z.enum(['submit', 'rerun', 'grade', 'review', 'render']);
export type ExecutionRequestKind = z.infer<typeof executionRequestKindSchema>;

/**
 * The frozen trial selection of one execution: the sealed manifest when the
 * execution was materialized from one, plus the materialized trial batch.
 */
export const storedExecutionSelectionSchema = z
  .object({
    manifest: trialSelectionManifestSchema.nullable(),
    trials: z.array(trialSelectionSchema),
  })
  .strict();
const attemptInterruptionSchema = controllerInterruptionSchema;
const attemptStopProofSchema = kubernetesStopProofSchema;
const attemptControllerNoStartSchema = controllerNoStartProofSchema;
const attemptTrialExecutionSchema = controllerTrialExecutionFailureSchema;
export const attemptFailureSchema = z.union([
  attemptInterruptionSchema,
  attemptStopProofSchema,
  attemptControllerNoStartSchema,
  attemptTrialExecutionSchema,
]);
export const trialActionKindSchema = z.enum(['grade', 'review', 'render']);
export type TrialActionKind = z.infer<typeof trialActionKindSchema>;
export const trialActionStateSchema = z.enum([
  'queued',
  'requested',
  'verified',
  'failed',
  'cancelled',
  'unknown',
]);
export type TrialActionState = z.infer<typeof trialActionStateSchema>;

export const modelCallPurposeSchema = z.enum(['trial', 'review', 'analysis']);
export type ModelCallPurpose = z.infer<typeof modelCallPurposeSchema>;
export const modelCallStatusSchema = z.enum(['pending', 'complete', 'incomplete']);
export type ModelCallStatus = z.infer<typeof modelCallStatusSchema>;

export const modelPriceSyncStatusSchema = z.enum(['ok', 'failed']);
export type ModelPriceSyncStatus = z.infer<typeof modelPriceSyncStatusSchema>;
/**
 * One value from the upstream price catalog. The catalog is external JSON, so
 * this is the one column that keeps JSON's shape; it is still an explicit
 * recursive schema rather than an open schema that accepts anything.
 */
export type PriceSourceValue =
  string | number | boolean | null | PriceSourceValue[] | { [key: string]: PriceSourceValue };
export const priceSourceValueSchema: z.ZodType<PriceSourceValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(priceSourceValueSchema),
    z.record(z.string(), priceSourceValueSchema),
  ]),
);
/** The catalog entry a price row was derived from, keyed by its source model. */
export const modelPriceSourceEntrySchema: z.ZodType<Record<string, PriceSourceValue>> = z.record(
  z.string(),
  priceSourceValueSchema,
);
export const modelRatesSchema = z.record(z.string(), z.string());
