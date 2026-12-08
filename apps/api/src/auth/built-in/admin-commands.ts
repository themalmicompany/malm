import { invitationRowSchema, memberRowSchema, type AdminCommand } from './admin.schema.ts';
import {
  AdminError,
  findMembership,
  findOrganization,
  link,
  resetTokenLifetimeSeconds,
  rolesIn,
  type AuthContext,
  type CommandContext,
} from './admin-shared.ts';

const invitationLifetimeMs = 48 * 60 * 60 * 1000;

const findInviter = async (context: AuthContext, organizationId: string) => {
  const rows = await context.adapter.findMany({
    model: 'member',
    where: [{ field: 'organizationId', value: organizationId }],
    limit: 100,
  });
  const members = rows.map((row) => memberRowSchema.parse(row));
  return (
    members.find((current) => rolesIn(current.role).includes('owner')) ??
    members.find((current) => rolesIn(current.role).includes('admin'))
  );
};

export const invite = async (
  { instance, baseUrl }: CommandContext,
  { org: reference, email, role }: Extract<AdminCommand, { command: 'invite' }>,
) => {
  const context = await instance.auth.$context;
  const organization = await findOrganization(context, reference);
  if (!organization) {
    throw new AdminError('ORGANIZATION_NOT_FOUND', `No organization matches ${reference}.`);
  }
  const invitee = await context.internalAdapter.findUserByEmail(email);
  if (invitee && (await findMembership(context, organization.id, invitee.user.id))) {
    throw new AdminError('ALREADY_MEMBER', `${email} already belongs to ${organization.name}.`);
  }
  const inviter = await findInviter(context, organization.id);
  if (!inviter) {
    throw new AdminError(
      'INVITER_NOT_FOUND',
      `${organization.name} has no owner or admin to attribute the invitation to.`,
    );
  }

  // A re-invite replaces the pending invitation instead of extending it, so an
  // id that leaked stops working.
  const pending = (
    await context.adapter.findMany({
      model: 'invitation',
      where: [
        { field: 'organizationId', value: organization.id },
        { field: 'email', value: email },
        { field: 'status', value: 'pending' },
      ],
    })
  ).map((row) => invitationRowSchema.parse(row));
  for (const previous of pending) {
    await context.adapter.update({
      model: 'invitation',
      where: [{ field: 'id', value: previous.id }],
      update: { status: 'canceled' },
    });
  }

  const id = context.generateId({ model: 'invitation' });
  if (!id) {
    throw new AdminError('INVITATION_ID_UNAVAILABLE', 'Better Auth did not generate an id.');
  }
  const invitation = invitationRowSchema.parse(
    await context.adapter.create({
      model: 'invitation',
      data: {
        id,
        organizationId: organization.id,
        email,
        role,
        status: 'pending',
        expiresAt: new Date(Date.now() + invitationLifetimeMs),
        createdAt: new Date(),
        inviterId: inviter.userId,
      },
      forceAllowId: true,
    }),
  );

  return {
    command: 'invite',
    organization: { id: organization.id, name: organization.name, slug: organization.slug },
    invitation: {
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      expiresAt: invitation.expiresAt.toISOString(),
    },
    acceptUrl: `${baseUrl.replace(/\/+$/u, '')}/accept-invitation?id=${encodeURIComponent(invitation.id)}`,
  };
};

export const resetLink = async (
  { instance, baseUrl, takeResetToken }: CommandContext,
  { email }: Extract<AdminCommand, { command: 'reset-link' }>,
) => {
  const context = await instance.auth.$context;
  if (!(await context.internalAdapter.findUserByEmail(email))) {
    throw new AdminError('USER_NOT_FOUND', `No user matches ${email}.`);
  }
  await instance.auth.api.requestPasswordReset({ body: { email } });
  const token = takeResetToken();
  if (!token) {
    throw new AdminError('RESET_TOKEN_UNAVAILABLE', 'Better Auth did not issue a reset token.');
  }
  return {
    command: 'reset-link',
    email,
    resetUrl: link(baseUrl, '/reset-password', token),
    expiresInSeconds: resetTokenLifetimeSeconds,
  };
};

export const unlock = async (
  { instance }: CommandContext,
  { email }: Extract<AdminCommand, { command: 'unlock' }>,
) => {
  const context = await instance.auth.$context;
  if (!(await context.internalAdapter.findUserByEmail(email))) {
    throw new AdminError('USER_NOT_FOUND', `No user matches ${email}.`);
  }
  await instance.unlockAccount(email);
  return { command: 'unlock', email, unlocked: true };
};
