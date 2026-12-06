import { z } from 'zod';
import {
  executionSchema,
  hostedEvalConfigSchema,
  inputReferenceSchema,
  trialSelectionManifestSchema,
} from '@malm/eval-contracts';

export const executionParamsSchema = z.object({
  orgId: z.uuid(),
  evaluationId: z.uuid(),
  executionId: z.uuid(),
});
export const executionOnlyParamsSchema = executionParamsSchema.omit({ evaluationId: true });
export const executionRowSchema = z
  .object(executionSchema.shape)
  .omit({ created_at: true, updated_at: true, cancel_requested_at: true })
  .extend({
    // Raw `client.execute` reads return timestamptz as text; the projection always
    // renders ISO timestamps, so coerce rather than requiring a driver Date object.
    created_at: z.coerce.date(),
    updated_at: z.coerce.date(),
    cancel_requested_at: z.coerce.date().nullable(),
    selection_manifest: trialSelectionManifestSchema.nullable().optional(),
  })
  .strip()
  .transform(({ id, created_at, updated_at, cancel_requested_at, selection_manifest, ...value }) =>
    executionSchema.parse({
      ...value,
      ...(selection_manifest ? { selection_manifest } : {}),
      id,
      created_at: created_at.toISOString(),
      updated_at: updated_at.toISOString(),
      cancel_requested_at: cancel_requested_at?.toISOString() ?? null,
    }),
  );
export const definitionRowSchema = z.object({
  config: hostedEvalConfigSchema,
  revision: z.number().int().positive(),
  input_manifest: inputReferenceSchema.nullable(),
});
export const countRowSchema = z.object({ count: z.coerce.number().int().nonnegative() });
export const inputVersionRowSchema = definitionRowSchema.omit({ config: true });
