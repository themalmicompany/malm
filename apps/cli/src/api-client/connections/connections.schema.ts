import { z } from 'zod';
import { connectionScopeSchema, connectionNameSchema, connectionAuthSchema } from '@malm/contracts';

export const receiptSchema = connectionScopeSchema.extend({
  auth: connectionAuthSchema,
  origin: z.string(),
  profile: z.string(),
  org_id: z.uuid(),
  id: z.uuid(),
  name: connectionNameSchema,
  completed: z.boolean().default(false),
  action: z.enum(['add', 'replace', 'delete']),
  expected_revision: z.number().int().nonnegative(),
});
