import { z } from 'zod';

/** Platform record/request IDs; authored labels and organization IDs have separate contracts. */
export const resourceIdSchema = z.uuid();

/** Who made the request: an organization API key or a signed-in user. */
export const actorSchema = z
  .object({ kind: z.enum(['api-key', 'user']), id: z.string().min(1) })
  .strict();
export type Actor = z.infer<typeof actorSchema>;

/** Verified identity; organization access is resolved and checked in the database. */
export const actorPrincipalSchema = z
  .object({
    actor: actorSchema,
    org_id: z.string().min(1),
    /** The organization's display name, read from the identity store at authentication. */
    organization_name: z.string().min(1).max(120).optional(),
  })
  .strict();
export type ActorPrincipal = z.infer<typeof actorPrincipalSchema>;

/** Application organization projection, not a mirror of identity users or memberships. */
export const organizationSchema = z
  .object({
    id: resourceIdSchema,
    status: z.enum(['active', 'suspended']),
  })
  .strict();
export type Organization = z.infer<typeof organizationSchema>;
/**
 * The organization as `GET /v1/me` reports it. The display name comes from the
 * identity store through the authenticated session, never from the product row.
 */
export const identityOrganizationSchema = organizationSchema.extend({
  name: z.string().min(1).max(120).optional(),
});
/**
 * `GET /v1/me` identity. The actor is the API key or user that made the request.
 * Unknown keys are accepted so future server fields do not break released CLI
 * parsers; the user details are opt-in via the `malm-identity-details: 1` header.
 */
export const accountIdentitySchema = z.object({
  actor: actorSchema,
  organization: identityOrganizationSchema,
  email: z.email().max(320).optional(),
  username: z.string().min(1).max(256).optional(),
  role: z.enum(['org:admin', 'org:member']).optional(),
});
export type AccountIdentity = z.infer<typeof accountIdentitySchema>;
