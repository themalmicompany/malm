import { z } from 'zod';

export const policyExpressionsSchema = z.object({
  using: z.string().optional(),
  withCheck: z.string().optional(),
});

export const snapshotPoliciesSchema = z.object({
  tables: z.record(
    z.string(),
    z.object({
      name: z.string(),
      policies: z
        .record(z.string(), policyExpressionsSchema.extend({ name: z.string() }))
        .optional(),
    }),
  ),
});
