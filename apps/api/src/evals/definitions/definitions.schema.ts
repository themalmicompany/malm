import { z } from 'zod';
import { actorSchema, resourceIdSchema } from '@malm/contracts';
import {
  evaluationSchema,
  evaluationListItemSchema,
  hostedEvalConfigSchema,
} from '@malm/eval-contracts';
import { createSelectSchema } from 'drizzle-zod';
import { evaluations } from '../database/tables/evaluations.ts';

export const evaluationParamsSchema = z
  .object({ orgId: resourceIdSchema, evaluationId: resourceIdSchema })
  .strict();

export const databaseEvaluationSchema = createSelectSchema(evaluations, {
  id: resourceIdSchema,
  org_id: resourceIdSchema,
  config: hostedEvalConfigSchema,
  revision: z.number().int().positive(),
})
  .pick({
    id: true,
    org_id: true,
    name: true,
    config: true,
    revision: true,
    created_by_kind: true,
    created_by_id: true,
    created_at: true,
    updated_at: true,
  })
  .transform(({ created_at, updated_at, revision, created_by_kind, created_by_id, ...row }) =>
    evaluationSchema.parse({
      ...row,
      revision,
      created_by: actorSchema.parse({ kind: created_by_kind, id: created_by_id }),
      created_at: created_at.toISOString(),
      updated_at: updated_at.toISOString(),
    }),
  );
export const databaseEvaluationSummarySchema = createSelectSchema(evaluations)
  .pick({
    id: true,
    org_id: true,
    name: true,
    revision: true,
    created_by_kind: true,
    created_by_id: true,
    created_at: true,
    updated_at: true,
  })
  .transform(({ created_at, updated_at, revision, created_by_kind, created_by_id, ...row }) =>
    evaluationListItemSchema.parse({
      ...row,
      revision,
      created_by: actorSchema.parse({ kind: created_by_kind, id: created_by_id }),
      created_at: created_at.toISOString(),
      updated_at: updated_at.toISOString(),
    }),
  );

export const cursorSchema = z
  .object({ created_at: z.iso.datetime(), id: resourceIdSchema })
  .strict();
export const encodedCursorSchema = z.string().transform((value, context) => {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
  } catch {
    context.addIssue({ code: 'custom', message: 'Invalid pagination cursor.' });
    return z.NEVER;
  }
});
