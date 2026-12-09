import { organizationRowSchema, type AdminCommand, type OrganizationRow } from './admin.schema.ts';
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

type ExistingUser = NonNullable<
  Awaited<ReturnType<AuthContext['internalAdapter']['findUserByEmail']>>
>;

/** A stable slug keeps `create-admin` idempotent for a repeated organization name. */
const slugify = (name: string) => {
  const slug = name
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, '-')
    .replaceAll(/^-+|-+$/gu, '')
    .slice(0, 50);
  return slug || 'organization';
};

/** `create-admin` also refuses a name that an organization already uses. */
const findOrganizationByName = async (
  context: AuthContext,
  name: string,
): Promise<OrganizationRow | undefined> => {
  const row = await context.adapter.findOne({
    model: 'organization',
    where: [{ field: 'name', value: name }],
  });
  return row ? organizationRowSchema.parse(row) : undefined;
};

const findExistingOrganization = async (context: AuthContext, slug: string, name: string) =>
  (await findOrganization(context, slug)) ?? (await findOrganizationByName(context, name));

type OwnerState = {
  user: { id: string; email: string };
  organization: OrganizationRow;
  role: string;
};

const ownerOutput = ({ user, organization, role }: OwnerState) => ({
  command: 'create-admin',
  user: { id: user.id, email: user.email },
  organization: { id: organization.id, name: organization.name, slug: organization.slug },
  membership: { role },
});

/** Issues the user's one-time set-password link; the role is read from `auth.member`. */
const setPasswordLink = async (
  { instance, baseUrl, takeResetToken }: CommandContext,
  state: OwnerState,
) => {
  await instance.auth.api.requestPasswordReset({ body: { email: state.user.email } });
  const token = takeResetToken();
  if (!token) {
    throw new AdminError('RESET_TOKEN_UNAVAILABLE', 'Better Auth did not issue a reset token.');
  }
  return {
    ...ownerOutput(state),
    setPasswordUrl: link(baseUrl, '/reset-password', token),
    expiresInSeconds: resetTokenLifetimeSeconds,
  };
};

const localCliKeyName = 'Malm local CLI';

/**
 * Gives the owner the supplied password only while no sign-in exists, so a rerun
 * never replaces a password the operator already holds. Every run with a password
 * also mints the organization API key the local CLI signs in with and revokes
 * the earlier ones.
 */
const setInitialPassword = async (
  { instance }: CommandContext,
  state: OwnerState,
  password: string,
) => {
  const context = await instance.auth.$context;
  const accounts = await context.internalAdapter.findAccounts(state.user.id);
  const created = !accounts.some((account) => account.providerId === 'credential');
  if (created) {
    await context.internalAdapter.linkAccount({
      userId: state.user.id,
      providerId: 'credential',
      accountId: state.user.id,
      password: await context.password.hash(password),
    });
  }
  const key = await instance.createOrganizationApiKey(
    state.organization.id,
    state.user.id,
    localCliKeyName,
  );
  // Only the newest local CLI key stays valid, so an interrupted run leaves no unused key behind.
  await context.adapter.deleteMany({
    model: 'apikey',
    where: [
      { field: 'referenceId', value: state.organization.id },
      { field: 'name', value: localCliKeyName },
      { field: 'id', value: key.id, operator: 'ne' },
    ],
  });
  return { ...ownerOutput(state), passwordSet: created, apiKey: key.key };
};

/** Refused before any row is written, so a bad password leaves no owner without a sign-in. */
const assertPasswordLength = ({ password }: AuthContext, supplied: string | undefined) => {
  if (supplied === undefined) {
    return;
  }
  const { minPasswordLength, maxPasswordLength } = password.config;
  if (supplied.length < minPasswordLength || supplied.length > maxPasswordLength) {
    throw new AdminError(
      'PASSWORD_LENGTH',
      `The password must be ${String(minPasswordLength)} to ${String(maxPasswordLength)} characters.`,
    );
  }
};

/** The operator sees a link, or with a password on stdin the identity, whether it was set and an API key. */
const ownerResult = (commandContext: CommandContext, state: OwnerState, password?: string) =>
  password === undefined
    ? setPasswordLink(commandContext, state)
    : setInitialPassword(commandContext, state, password);

/** The link state for a user who already owns the organization, if they do. */
const existingOwner = async (
  context: AuthContext,
  user: ExistingUser['user'],
  organization: OrganizationRow | undefined,
) => {
  const membership = organization
    ? await findMembership(context, organization.id, user.id)
    : undefined;
  if (organization && membership && rolesIn(membership.role).includes('owner')) {
    return { user, organization, role: membership.role };
  }
  return undefined;
};

/**
 * Idempotent only for the same owner. A user created by another path must
 * never be adopted as the owner of a new organization. A user with no sign-in
 * account and no membership is only ever left by an interrupted create-admin,
 * so it can be resumed.
 */
const assertResumable = async (context: AuthContext, existing: ExistingUser, email: string) => {
  const anyMembership = await context.adapter.findOne({
    model: 'member',
    where: [{ field: 'userId', value: existing.user.id }],
  });
  if (existing.accounts.length > 0 || anyMembership) {
    throw new AdminError(
      'USER_EXISTS',
      `The email ${email} already has a user; run create-admin only for a new address.`,
    );
  }
};

const assertOrganizationFree = (
  existing: OrganizationRow | undefined,
  requested: { name: string; slug: string; email: string },
) => {
  if (!existing) {
    return;
  }
  if (existing.name !== requested.name) {
    throw new AdminError(
      'ORGANIZATION_SLUG_CONFLICT',
      `The slug ${requested.slug} already belongs to ${existing.name}.`,
    );
  }
  throw new AdminError(
    'ORGANIZATION_EXISTS',
    `The organization ${requested.name} already exists; invite ${requested.email} instead.`,
  );
};

export const createAdmin = async (
  commandContext: CommandContext,
  {
    email,
    name,
    org: organizationName,
    slug: requestedSlug,
  }: Extract<AdminCommand, { command: 'create-admin' }>,
  password?: string,
) => {
  const { instance } = commandContext;
  const slug = requestedSlug ?? slugify(organizationName);
  const context = await instance.auth.$context;
  assertPasswordLength(context, password);
  const existingOrganization = await findExistingOrganization(context, slug, organizationName);
  const existingUser = await context.internalAdapter.findUserByEmail(email, {
    includeAccounts: true,
  });

  if (existingUser?.user) {
    const owner = await existingOwner(context, existingUser.user, existingOrganization);
    if (owner) {
      return ownerResult(commandContext, owner, password);
    }
    await assertResumable(context, existingUser, email);
  }
  assertOrganizationFree(existingOrganization, { name: organizationName, slug, email });

  const user =
    existingUser?.user ??
    (await context.internalAdapter.createUser(
      { email, name, emailVerified: false },
      {
        method: 'admin',
      },
    ));
  const organization = organizationRowSchema.parse(
    await instance.auth.api.createOrganization({
      body: { name: organizationName, slug, userId: user.id },
    }),
  );
  const membership = await findMembership(context, organization.id, user.id);
  if (!membership) {
    throw new AdminError('MEMBERSHIP_MISSING', 'The new organization has no owner membership.');
  }
  return ownerResult(commandContext, { user, organization, role: membership.role }, password);
};
