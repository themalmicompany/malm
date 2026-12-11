import { z } from 'zod';
import { secretFieldSchema, resourceIdSchema } from '@malm/contracts';

/** A secret stored in Malm's own encrypted secret store, pinned by row version. */
export const malmStoreReferenceSchema = z.strictObject({
  store: z.literal('malm'),
  secret_id: resourceIdSchema,
  version: z.number().int().positive(),
  field: secretFieldSchema,
});
