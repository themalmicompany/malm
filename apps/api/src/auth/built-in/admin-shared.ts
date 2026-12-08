import type { createBuiltInAuth } from './index.ts';
import {
  memberRowSchema,
  organizationReferenceSchema,
  organizationRowSchema,
  type OrganizationRow,
} from './admin.schema.ts';

export const resetTokenLifetimeSeconds = 60 * 60;

export type AuthInstance = Awaited<ReturnType<typeof createBuiltInAuth>>;
export type AuthContext = Awaited<AuthInstance['auth']['$context']>;

/** A failure with a stable code and an operator-facing message. */
export class AdminError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AdminError';
  }
}

export type CommandContext = {
  instance: AuthInstance;
  baseUrl: string;
  takeResetToken: () => string | undefined;
};

export const rolesIn = (role: string) => role.split(',').map((part) => part.trim());

export const findOrganization = async (
  context: AuthContext,
  reference: string,
): Promise<OrganizationRow | undefined> => {
  // Organizations use one UUID id; any other reference names the slug.
  const byId = organizationReferenceSchema.safeParse(reference).success
    ? await context.adapter.findOne({
        model: 'organization',
        where: [{ field: 'id', value: reference }],
      })
    : undefined;
  if (byId) {
    return organizationRowSchema.parse(byId);
  }
  const bySlug = await context.adapter.findOne({
    model: 'organization',
    where: [{ field: 'slug', value: reference }],
  });
  return bySlug ? organizationRowSchema.parse(bySlug) : undefined;
};

export const findMembership = async (
  context: AuthContext,
  organizationId: string,
  userId: string,
) => {
  const row = await context.adapter.findOne({
    model: 'member',
    where: [
      { field: 'organizationId', value: organizationId },
      { field: 'userId', value: userId },
    ],
  });
  return row ? memberRowSchema.parse(row) : undefined;
};

/** Builds the one-time link the web pages will consume in 230e. */
export const link = (baseUrl: string, path: string, token: string) =>
  `${baseUrl.replace(/\/+$/u, '')}${path}?token=${encodeURIComponent(token)}`;
