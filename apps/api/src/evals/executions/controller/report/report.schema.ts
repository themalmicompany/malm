import { z } from 'zod';
import {
  controllerActionClaimSchema,
  controllerExecutionSummarySchema,
  controllerReportReplySchema,
  sha256Schema,
} from '@malm/eval-contracts';

export const controllerReportRequestedSchema = z
  .object({
    scope: controllerActionClaimSchema,
    artifact_sha256: sha256Schema,
    summary: controllerExecutionSummarySchema,
  })
  .strict();

export const controllerReportRenderedSchema = controllerReportRequestedSchema
  .extend({
    html: z.string().max(128 * 1024),
    interactive: controllerReportReplySchema.shape.interactive,
    resources: controllerReportReplySchema.shape.resources,
  })
  .strict();
