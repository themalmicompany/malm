import { z } from 'zod';
import { resourceIdSchema, uuidSchema } from '@malm/contracts';
import { sha256Schema } from '@malm/eval-contracts';

/**
 * Browser report path. `orgId` is the product organization's external id,
 * because the live membership check is addressed by it: a built-in Better Auth
 * UUID v7 id, a 32-alphanumeric id minted before the switch, or a retained
 * `org_...` id. `revision` is the acknowledged report manifest sha256
 * (`checkpoint_sha256`) that already identifies a report revision.
 */
export const browserOrganizationIdSchema = z.union([
  uuidSchema,
  z.string().regex(/^org_[A-Za-z0-9]+$/u),
  z.string().regex(/^[A-Za-z0-9]{32}$/u),
]);

export const browserReportParamsSchema = z.object({
  orgId: browserOrganizationIdSchema,
  evaluationId: resourceIdSchema,
  executionId: resourceIdSchema,
  revision: sha256Schema,
});

/** Explicit reader/frame/download selection; `Accept` decides when neither is present. */
export const browserReportQuerySchema = z.object({
  download: z.string().optional(),
  view: z.string().optional(),
});

/**
 * Browser analysis path. `orgId` is the product organization's external id; the
 * evaluation, execution and analysis ids select one analysis identity without
 * reusing the execution report revision.
 */
export const browserAnalysisParamsSchema = z.object({
  orgId: browserOrganizationIdSchema,
  evaluationId: resourceIdSchema,
  executionId: resourceIdSchema,
  analysisId: resourceIdSchema,
});
