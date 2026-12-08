import { z } from 'zod';

/** The three settings the operator entrypoint requires; no other API config. */
export const authAdminConfigSchema = z.object({
  AUTH_DATABASE_URL: z.url(),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),
});

export const operatorEmailSchema = z.email();
/** An organization reference is either its UUID id or its slug. */
export const organizationReferenceSchema = z.uuid();
export const inviteRoleSchema = z.enum(['member', 'admin']);

/**
 * Operator arguments, validated at the trust boundary. Every object is strict,
 * so a flag the command does not take (such as `--password`) is an error rather
 * than silently ignored.
 */
const createAdminArgsSchema = z
  .object({
    command: z.literal('create-admin'),
    email: operatorEmailSchema,
    name: z.string().min(1).max(120),
    org: z.string().min(1).max(120),
    slug: z
      .string()
      .min(1)
      .max(50)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
      .optional(),
    // The password itself is never a flag; this says it arrives on stdin.
    'password-source': z.literal('stdin').optional(),
  })
  .strict();
const inviteArgsSchema = z
  .object({
    command: z.literal('invite'),
    org: z.string().min(1),
    email: operatorEmailSchema,
    role: inviteRoleSchema,
  })
  .strict();
const resetLinkArgsSchema = z
  .object({ command: z.literal('reset-link'), email: operatorEmailSchema })
  .strict();
const unlockArgsSchema = z
  .object({ command: z.literal('unlock'), email: operatorEmailSchema })
  .strict();

export const adminCommandSchema = z.discriminatedUnion('command', [
  createAdminArgsSchema,
  inviteArgsSchema,
  resetLinkArgsSchema,
  unlockArgsSchema,
]);

export type AdminCommand = z.infer<typeof adminCommandSchema>;

/** The adapter returns camelCase rows; parse only the fields the CLI reads. */
export const organizationRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
});
export const memberRowSchema = z.object({ id: z.string(), userId: z.string(), role: z.string() });
export const invitationRowSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: z.string().nullable(),
  expiresAt: z.coerce.date(),
});

export type OrganizationRow = z.infer<typeof organizationRowSchema>;
