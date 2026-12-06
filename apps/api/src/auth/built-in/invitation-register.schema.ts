import { z } from 'zod';

/**
 * The invite-only account creation body. The email is never accepted from the
 * client: it is the invitation's email, read server-side. `.strict()` rejects a
 * client-supplied `email` (or any other field) instead of silently ignoring it.
 */
export const invitationRegisterBodySchema = z
  .object({
    invitationId: z.string().min(1).max(191),
    name: z.string().min(1).max(120),
    password: z.string().min(1).max(8192),
  })
  .strict();
