import { pathToFileURL } from 'node:url';
import { APIError } from 'better-auth/api';
import { RestrictedRoleError } from '../../database/connection.ts';
import { createBuiltInAuth } from './index.ts';
import { normalizeAccountEmail } from './lockout.ts';
import {
  adminCommandSchema,
  authAdminConfigSchema,
  invitationRowSchema,
  memberRowSchema,
  organizationReferenceSchema,
  organizationRowSchema,
  type AdminCommand,
  type OrganizationRow,
} from './admin.schema.ts';

/**
 * Trusted operator entrypoint for built-in identity. It runs with the same
 * restricted `malm_auth` credential as the API, never takes a password, and
 * prints one JSON line per command. Tokens appear only on stdout; nothing here
 * logs them.
 */
const invitationLifetimeMs = 48 * 60 * 60 * 1000;
const resetTokenLifetimeSeconds = 60 * 60;

type AuthInstance = Awaited<ReturnType<typeof createBuiltInAuth>>;

/** A failure with a stable code and an operator-facing message. */
class AdminError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AdminError';
  }
}

export type AuthAdminResult =
  | { ok: true; output: Record<string, unknown> }
  | { ok: false; error: { code: string; message: string } };

const usage = 'Usage: auth:admin <create-admin|invite|reset-link|unlock> [--flag value ...]';
const commands = ['create-admin', 'invite', 'reset-link', 'unlock'];

const parseArgs = (argv: string[]) => {
  const [command, ...rest] = argv;
  if (!command) {
    throw new AdminError('MISSING_COMMAND', usage);
  }
  const flags = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token?.startsWith('--') || token.length === 2) {
      throw new AdminError('INVALID_ARGUMENTS', `Unexpected argument: ${token ?? ''}. ${usage}`);
    }
    const name = token.slice(2);
    if (flags.has(name)) {
      throw new AdminError('INVALID_ARGUMENTS', `Flag ${token} appears more than once. ${usage}`);
    }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new AdminError('MISSING_ARGUMENT', `Missing a value for ${token}. ${usage}`);
    }
    flags.set(name, value);
    index += 1;
  }
  return { command, flags };
};

/** Validates the parsed flags against the command's schema at the trust boundary. */
const parseCommand = (command: string, flags: Map<string, string>): AdminCommand => {
  if (!commands.includes(command)) {
    throw new AdminError('UNKNOWN_COMMAND', `Unknown command: ${command}. ${usage}`);
  }
  const raw: Record<string, unknown> = {};
  for (const [name, value] of flags) {
    raw[name] = name === 'email' ? normalizeAccountEmail(value) : value;
  }
  // `command` is the subcommand, never a flag; a --command flag is an unknown key.
  if ('command' in raw) {
    throw new AdminError('INVALID_ARGUMENTS', `Unknown flag: --command. ${usage}`);
  }
  raw['command'] = command;
  const parsed = adminCommandSchema.safeParse(raw);
  if (parsed.success) {
    return parsed.data;
  }
  const issues = parsed.error.issues;
  const unknown = issues.find((issue) => issue.code === 'unrecognized_keys');
  if (unknown) {
    throw new AdminError(
      'INVALID_ARGUMENTS',
      `Unknown flag: --${unknown.keys.join(' --')}. ${usage}`,
    );
  }
  // Flag values are always strings, so a type issue means the flag is missing.
  const missing = issues.find((issue) => issue.code === 'invalid_type');
  if (missing) {
    throw new AdminError(
      'MISSING_ARGUMENT',
      `Missing --${String(missing.path[0] ?? '')}. ${usage}`,
    );
  }
  const field = String(issues[0]?.path[0] ?? '');
  const value = flags.get(field) ?? '';
  const message =
    field === 'email'
      ? `Not an email address: ${value}`
      : field === 'role'
        ? 'The role must be member or admin.'
        : `Invalid --${field}: ${value}`;
  throw new AdminError('INVALID_ARGUMENT', message);
};

/** A stable slug keeps `create-admin` idempotent for a repeated organization name. */
const slugify = (name: string) => {
  const slug = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 50);
  return slug || 'organization';
};

const rolesIn = (role: string) => role.split(',').map((part) => part.trim());

const findOrganization = async (
  context: Awaited<AuthInstance['auth']['$context']>,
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

/** `create-admin` also refuses a name that an organization already uses. */
const findOrganizationByName = async (
  context: Awaited<AuthInstance['auth']['$context']>,
  name: string,
): Promise<OrganizationRow | undefined> => {
  const row = await context.adapter.findOne({
    model: 'organization',
    where: [{ field: 'name', value: name }],
  });
  return row ? organizationRowSchema.parse(row) : undefined;
};

const findMembership = async (
  context: Awaited<AuthInstance['auth']['$context']>,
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

const findInviter = async (
  context: Awaited<AuthInstance['auth']['$context']>,
  organizationId: string,
) => {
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

/** Builds the one-time link the web pages will consume in 230e. */
const link = (baseUrl: string, path: string, token: string) =>
  `${baseUrl.replace(/\/+$/u, '')}${path}?token=${encodeURIComponent(token)}`;

type CommandContext = {
  instance: AuthInstance;
  baseUrl: string;
  takeResetToken: () => string | undefined;
};

/** Issues the user's one-time set-password link; the role is read from `auth.member`. */
const setPasswordLink = async (
  instance: AuthInstance,
  baseUrl: string,
  takeResetToken: () => string | undefined,
  state: {
    user: { id: string; email: string };
    organization: OrganizationRow;
    role: string;
  },
) => {
  await instance.auth.api.requestPasswordReset({ body: { email: state.user.email } });
  const token = takeResetToken();
  if (!token) {
    throw new AdminError('RESET_TOKEN_UNAVAILABLE', 'Better Auth did not issue a reset token.');
  }
  return {
    command: 'create-admin',
    user: { id: state.user.id, email: state.user.email },
    organization: {
      id: state.organization.id,
      name: state.organization.name,
      slug: state.organization.slug,
    },
    membership: { role: state.role },
    setPasswordUrl: link(baseUrl, '/reset-password', token),
    expiresInSeconds: resetTokenLifetimeSeconds,
  };
};

const createAdmin = async (
  { instance, baseUrl, takeResetToken }: CommandContext,
  {
    email,
    name,
    org: organizationName,
    slug: requestedSlug,
  }: Extract<AdminCommand, { command: 'create-admin' }>,
) => {
  const slug = requestedSlug ?? slugify(organizationName);
  const context = await instance.auth.$context;
  const existingOrganization =
    (await findOrganization(context, slug)) ??
    (await findOrganizationByName(context, organizationName));
  const existingUser = await context.internalAdapter.findUserByEmail(email, {
    includeAccounts: true,
  });

  // Idempotent only for the same owner. A user created by another path must
  // never be adopted as the owner of a new organization.
  let resumable: NonNullable<typeof existingUser>['user'] | undefined;
  if (existingUser?.user) {
    const membership = existingOrganization
      ? await findMembership(context, existingOrganization.id, existingUser.user.id)
      : undefined;
    if (existingOrganization && membership && rolesIn(membership.role).includes('owner')) {
      return setPasswordLink(instance, baseUrl, takeResetToken, {
        user: existingUser.user,
        organization: existingOrganization,
        role: membership.role,
      });
    }
    // A user with no sign-in account and no membership is only ever left by an
    // interrupted create-admin, so resume it.
    const anyMembership = await context.adapter.findOne({
      model: 'member',
      where: [{ field: 'userId', value: existingUser.user.id }],
    });
    if (existingUser.accounts.length > 0 || anyMembership) {
      throw new AdminError(
        'USER_EXISTS',
        `The email ${email} already has a user; run create-admin only for a new address.`,
      );
    }
    resumable = existingUser.user;
  }

  if (existingOrganization) {
    if (existingOrganization.name !== organizationName) {
      throw new AdminError(
        'ORGANIZATION_SLUG_CONFLICT',
        `The slug ${slug} already belongs to ${existingOrganization.name}.`,
      );
    }
    throw new AdminError(
      'ORGANIZATION_EXISTS',
      `The organization ${organizationName} already exists; invite ${email} instead.`,
    );
  }

  const user =
    resumable ??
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
  return setPasswordLink(instance, baseUrl, takeResetToken, {
    user,
    organization,
    role: membership.role,
  });
};

const invite = async (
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

const resetLink = async (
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

const unlock = async (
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

const runCommand = (
  args: AdminCommand,
  context: CommandContext,
): Promise<Record<string, unknown>> => {
  switch (args.command) {
    case 'create-admin':
      return createAdmin(context, args);
    case 'invite':
      return invite(context, args);
    case 'reset-link':
      return resetLink(context, args);
    case 'unlock':
      return unlock(context, args);
  }
};

/** Runs one operator command and returns its JSON output or a stable error. */
export const runAuthAdmin = async (
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<AuthAdminResult> => {
  try {
    const { command, flags } = parseArgs(argv);
    const args = parseCommand(command, flags);
    const config = authAdminConfigSchema.safeParse(env);
    if (!config.success) {
      const missing = [...new Set(config.error.issues.map((issue) => String(issue.path[0] ?? '')))]
        .filter(Boolean)
        .sort();
      throw new AdminError(
        'MISSING_ENV',
        `Set ${missing.join(', ')} to run the operator commands.`,
      );
    }

    let resetToken: string | undefined;
    const instance = await createBuiltInAuth({
      databaseUrl: config.data.AUTH_DATABASE_URL,
      secret: config.data.BETTER_AUTH_SECRET,
      baseUrl: config.data.BETTER_AUTH_URL,
      resetPassword: ({ token }) => {
        resetToken = token;
        return Promise.resolve();
      },
    });
    try {
      const output = await runCommand(args, {
        instance,
        baseUrl: config.data.BETTER_AUTH_URL,
        takeResetToken: () => {
          const token = resetToken;
          resetToken = undefined;
          return token;
        },
      });
      return { ok: true, output };
    } finally {
      await instance.close();
    }
  } catch (error) {
    if (error instanceof AdminError) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    if (error instanceof RestrictedRoleError) {
      return { ok: false, error: { code: 'AUTH_ROLE_REQUIRED', message: error.message } };
    }
    if (error instanceof APIError) {
      return {
        ok: false,
        error: {
          code: typeof error.body?.code === 'string' ? error.body.code : 'ADMIN_FAILED',
          message: typeof error.body?.message === 'string' ? error.body.message : error.message,
        },
      };
    }
    // Unexpected errors can name a connection target; keep the line free of internals.
    return {
      ok: false,
      error: { code: 'ADMIN_FAILED', message: 'The operator command failed unexpectedly.' },
    };
  }
};

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const result = await runAuthAdmin(process.argv.slice(2), process.env);
  if (result.ok) {
    console.log(JSON.stringify(result.output));
  } else {
    // A stable code and message, on one line, so an operator script can branch.
    console.error(JSON.stringify(result.error));
    process.exitCode = 1;
  }
}
