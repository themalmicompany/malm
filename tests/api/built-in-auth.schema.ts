import { z } from 'zod';

export const signUpResponseSchema = z.object({
  token: z.string().min(1),
  user: z.object({ id: z.string().min(1), email: z.string() }),
});
export const organizationResponseSchema = z.object({ id: z.string().min(1), name: z.string() });
export const invitationResponseSchema = z.object({
  id: z.string().min(1),
  email: z.string(),
  role: z.string(),
});
export const activeRoleResponseSchema = z.object({ role: z.string() });
export const errorResponseSchema = z.object({ code: z.string() });
export const apiErrorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
export const adminErrorSchema = z.object({ code: z.string(), message: z.string() });
export const execFileFailureSchema = z.object({
  status: z.number().optional(),
  stderr: z.string().optional(),
});
const adminOrganizationSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  slug: z.string().min(1),
});
export const adminCreateOutputSchema = z.object({
  command: z.literal('create-admin'),
  user: z.object({ id: z.string().min(1), email: z.string() }),
  organization: adminOrganizationSchema,
  membership: z.object({ role: z.string() }),
  setPasswordUrl: z.string(),
  expiresInSeconds: z.number(),
});
/** `create-admin` with a password on stdin: the identity, whether this run set the password and the organization API key. */
export const adminPasswordOutputSchema = z.object({
  command: z.literal('create-admin'),
  organization: adminOrganizationSchema,
  membership: z.object({ role: z.string() }),
  passwordSet: z.boolean(),
  apiKey: z.string(),
});
export const adminInviteOutputSchema = z.object({
  command: z.literal('invite'),
  organization: adminOrganizationSchema,
  invitation: z.object({
    id: z.string().min(1),
    email: z.string(),
    role: z.string(),
    expiresAt: z.string(),
  }),
  acceptUrl: z.string(),
});
export const adminResetOutputSchema = z.object({
  command: z.literal('reset-link'),
  email: z.string(),
  resetUrl: z.string(),
  expiresInSeconds: z.number(),
});
export const adminUnlockOutputSchema = z.object({
  command: z.literal('unlock'),
  email: z.string(),
  unlocked: z.boolean(),
});
export const lockedResponseSchema = z
  .object({
    code: z.literal('ACCOUNT_LOCKED'),
    message: z.string(),
  })
  .loose();
export const apiErrorStatusSchema = z.object({ statusCode: z.number() });

export const deviceCodeResponseSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string(),
  verification_uri_complete: z.string(),
  expires_in: z.number(),
  interval: z.number(),
});
export const cliTokenPairSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number(),
  refresh_expires_in: z.number(),
});
export const deviceErrorSchema = z.object({ error: z.string(), error_description: z.string() });
/** The pending request the approval page claims and renders. */
export const pageDeviceStatusSchema = z.object({
  user_code: z.string(),
  status: z.string(),
  client_id: z.string().optional(),
  scope: z.string().nullish(),
});
/** The organization choices the page offers. */
export const pageOrganizationListSchema = z.array(
  z.object({ id: z.string().min(1), name: z.string() }),
);
/** The member list the members page renders. */
export const pageMemberListSchema = z.object({
  members: z.array(
    z.object({
      id: z.string().min(1),
      userId: z.string().min(1),
      organizationId: z.string().min(1),
      role: z.string(),
      user: z.object({ id: z.string().min(1), email: z.string(), name: z.string().nullish() }),
    }),
  ),
  total: z.number().int(),
});
/** Pending invitations as an owner or admin sees them. */
export const pageInvitationListSchema = z.array(
  z.object({ id: z.string().min(1), email: z.string(), role: z.string(), status: z.string() }),
);
/** The removed membership `remove-member` answers with. */
export const pageRemovedMemberSchema = z.object({
  member: z
    .object({
      id: z.string().min(1),
      userId: z.string().min(1),
      organizationId: z.string().min(1),
      role: z.string(),
    })
    .loose(),
});
