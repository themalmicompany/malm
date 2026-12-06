import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';

export const orgParamsSchema = z.object({ orgId: resourceIdSchema }).loose();
export const accessClassSchema = z.enum([
  'organization',
  'organization_admin',
  'identity',
  'internal',
  'public',
  'oauth_callback',
  'browser_session',
  'built_in_auth',
  'html_page',
]);
export const routeAccessSchema = z.object({ access: accessClassSchema });
export const httpStatusSchema = z.object({ statusCode: z.number() });

export const requestScopeSchema = z.object({
  orgId: resourceIdSchema.optional(),
  evaluationId: resourceIdSchema.optional(),
  executionId: resourceIdSchema.optional(),
});
