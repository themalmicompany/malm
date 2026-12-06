import { z } from 'zod';
import { connectionFieldSchema, resourceIdSchema } from '@malm/contracts';

/** A secret stored in Malm's own encrypted connection store, pinned by row version. */
export const malmStoreReferenceSchema = z.strictObject({
  store: z.literal('malm'),
  connection_id: resourceIdSchema,
  version: z.number().int().positive(),
  field: connectionFieldSchema,
});
