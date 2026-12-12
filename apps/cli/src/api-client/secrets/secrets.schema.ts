import { z } from 'zod';
import { secretScopeSchema, secretNameSchema, secretAuthSchema } from '@malm/contracts';

export const receiptSchema = secretScopeSchema.extend({
  auth: secretAuthSchema,
  origin: z.string(),
  profile: z.string(),
  org_id: z.uuid(),
  id: z.uuid(),
  name: secretNameSchema,
  completed: z.boolean().default(false),
  action: z.enum(['add', 'replace', 'delete']),
  expected_revision: z.number().int().nonnegative(),
});
