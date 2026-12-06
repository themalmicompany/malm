import { z } from 'zod';
import { checkpointReferenceSchema, publicationStateSchema } from '@malm/eval-contracts';

export const publicPointerSchema = z.object({
  slug: z.string(),
  approved: checkpointReferenceSchema,
});
export const definitionSourceSchema = z.object({
  config: z.json(),
  revision: z.number().int().positive(),
});
export const pendingPublicationRowSchema = z.object({
  publication_id: z.uuid(),
  org_id: z.uuid(),
  evaluation_id: z.uuid(),
  execution_id: z.uuid().nullable(),
  slug: z.string(),
  state: publicationStateSchema,
});
// Postgres unique_violation, e.g. a publication slug another row already holds.
export const uniqueViolationSchema = z.object({ code: z.literal('23505') });
