import { z } from 'zod';

export const organizationLifecycleSchema = z.object({
  id: z.uuid(),
  status: z.enum(['active', 'suspended']),
});
export const lifecycleConfigSchema = z.object({
  POLICY_DATABASE_URL: z.url(),
  ORG_ID: z.string().min(1),
  ORGANIZATION_ACTION: z.enum(['suspend', 'resume']),
});
