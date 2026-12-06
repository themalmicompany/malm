import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import type { z } from 'zod';
import {
  activeRoleResponseSchema,
  adminCreateOutputSchema,
  adminErrorSchema,
  adminInviteOutputSchema,
  adminResetOutputSchema,
  adminUnlockOutputSchema,
  errorResponseSchema,
  execFileFailureSchema,
  invitationResponseSchema,
} from './built-in-auth.schema.ts';
import { ORG_NOT_SELECTED } from '../../apps/api/src/auth/built-in/index.ts';
import { runAuthAdmin } from '../../apps/api/src/auth/built-in/admin.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useBuiltInAuthServer,
  url,
  baseUrl,
  usage,
  suffix,
  origin,
  fixture,
  roleUrl,
  post,
  resetRateLimits,
  signUpAs,
  signUp,
  createOrganizationFor,
  adminEnv,
  adminOutput,
  expectAdminError,
  tokenFromLink,
  resetPasswordWith,
  setActiveOrganization,
  badSignIn,
  goodSignIn,
} from './built-in-auth.fixture.ts';

useBuiltInAuthServer();

const activeRole = async (token: string) => {
  const response = await fetch(`${origin}/api/auth/organization/get-active-member-role`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return {
    status: response.status,
    body: activeRoleResponseSchema.parse(await response.json()),
  };
};

test.skipIf(!dbUrl)(
  'an owner invites by API and only the invited email accepts into the organization',
  async () => {
    const { builtInAuth } = fixture();
    const owner = await signUp('invite-owner');
    const org = await createOrganizationFor(
      owner.user.id,
      `Found230c Invite ${suffix}`,
      `found230c-invite-${suffix}`,
    );
    await setActiveOrganization(owner.token, org.id);

    const inviteeEmail = `found230c-invitee-${suffix}@example.test`;
    const invited = await post(
      'organization/invite-member',
      { organizationId: org.id, email: inviteeEmail, role: 'member' },
      { token: owner.token },
    );
    expect({ status: invited.status }).toStrictEqual({ status: 200 });
    const invitation = invitationResponseSchema.parse(invited.body);
    expect(invitation.email).toBe(inviteeEmail);

    const stranger = await signUp('invite-stranger');
    const refused = await post(
      'organization/accept-invitation',
      { invitationId: invitation.id },
      { token: stranger.token },
    );
    expect({
      status: refused.status,
      code: errorResponseSchema.parse(refused.body).code,
    }).toStrictEqual({ status: 403, code: 'YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION' });

    const invitee = await signUpAs(inviteeEmail, 'invitee');
    const accepted = await post(
      'organization/accept-invitation',
      { invitationId: invitation.id },
      { token: invitee.token },
    );
    expect({ status: accepted.status }).toStrictEqual({ status: 200 });

    const principal = await builtInAuth.resolvePrincipal(
      new Headers({ authorization: `Bearer ${invitee.token}` }),
    );
    expect(principal).toStrictEqual({
      actor: { kind: 'user', id: invitee.user.id },
      org_id: org.id,
      organization_name: org.name,
    });
    expect(await activeRole(invitee.token)).toStrictEqual({
      status: 200,
      body: { role: 'member' },
    });
  },
);

test.skipIf(!dbUrl)(
  'a member cannot invite or remove anyone, and removal revokes the principal',
  async () => {
    const { builtInAuth } = fixture();
    const owner = await signUp('limit-owner');
    const org = await createOrganizationFor(
      owner.user.id,
      `Found230c Limits ${suffix}`,
      `found230c-limits-${suffix}`,
    );
    await setActiveOrganization(owner.token, org.id);

    const inviteMember = async (email: string) =>
      invitationResponseSchema.parse(
        (
          await post(
            'organization/invite-member',
            { organizationId: org.id, email, role: 'member' },
            { token: owner.token },
          )
        ).body,
      );
    const memberEmail = `found230c-member-${suffix}@example.test`;
    const otherEmail = `found230c-other-member-${suffix}@example.test`;
    const invited = await inviteMember(memberEmail);
    const otherInvited = await inviteMember(otherEmail);
    const member = await signUpAs(memberEmail, 'limit-member');
    const other = await signUpAs(otherEmail, 'other-member');
    for (const [user, invitation] of [
      [member, invited],
      [other, otherInvited],
    ] as const) {
      const accepted = await post(
        'organization/accept-invitation',
        { invitationId: invitation.id },
        { token: user.token },
      );
      expect({ status: accepted.status }).toStrictEqual({ status: 200 });
    }

    const memberInvite = await post(
      'organization/invite-member',
      { organizationId: org.id, email: `found230c-other-${suffix}@example.test`, role: 'member' },
      { token: member.token },
    );
    expect({
      status: memberInvite.status,
      code: errorResponseSchema.parse(memberInvite.body).code,
    }).toStrictEqual({
      status: 403,
      code: 'YOU_ARE_NOT_ALLOWED_TO_INVITE_USERS_TO_THIS_ORGANIZATION',
    });

    const memberRemove = await post(
      'organization/remove-member',
      { memberIdOrEmail: otherEmail, organizationId: org.id },
      { token: member.token },
    );
    // Better Auth 1.7.28 answers this permission failure with 401, not 403.
    expect({
      status: memberRemove.status,
      code: errorResponseSchema.parse(memberRemove.body).code,
    }).toStrictEqual({ status: 401, code: 'YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_MEMBER' });

    // The member resolves before removal and is refused after it.
    expect(
      await builtInAuth.resolvePrincipal(new Headers({ authorization: `Bearer ${member.token}` })),
    ).toStrictEqual({
      actor: { kind: 'user', id: member.user.id },
      org_id: org.id,
      organization_name: org.name,
    });

    const removed = await post(
      'organization/remove-member',
      { memberIdOrEmail: memberEmail, organizationId: org.id },
      { token: owner.token },
    );
    expect({ status: removed.status }).toStrictEqual({ status: 200 });

    await expect(
      builtInAuth.resolvePrincipal(new Headers({ authorization: `Bearer ${member.token}` })),
    ).rejects.toMatchObject({ status: 403, code: ORG_NOT_SELECTED });
  },
);

test.skipIf(!dbUrl)(
  'create-admin is idempotent and both links set a password that can sign in',
  async () => {
    const { db } = fixture();
    const email = `found230c-admin-${suffix}@example.test`;
    const organizationName = `Found230c Admin ${suffix}`;
    const command = [
      'create-admin',
      '--email',
      email,
      '--name',
      'Operator Admin',
      '--org',
      organizationName,
    ];

    const first = adminOutput(adminCreateOutputSchema, await runAuthAdmin(command, adminEnv()));
    const second = adminOutput(adminCreateOutputSchema, await runAuthAdmin(command, adminEnv()));
    expect(second.organization.id).toBe(first.organization.id);
    expect(second.user.id).toBe(first.user.id);
    expect({ ...second.membership }).toStrictEqual({ role: 'owner' });
    expect(first.setPasswordUrl).not.toBe(second.setPasswordUrl);

    const users = await db.execute<{ count: number; email: string }>(
      sql`SELECT count(*)::int AS count, min(email) AS email FROM auth."user" WHERE email = ${email}`,
    );
    expect(users.rows).toStrictEqual([{ count: 1, email }]);
    const organizations = await db.execute<{ count: number; id: string }>(
      sql`SELECT count(*)::int AS count, min(id::text) AS id FROM auth.organization WHERE slug = ${first.organization.slug}`,
    );
    expect(organizations.rows).toStrictEqual([{ count: 1, id: first.organization.id }]);
    const linked = await db.execute<{ count: number; name: string }>(
      sql`SELECT count(*)::int AS count, min(a.name) AS name FROM malm.organizations o
        JOIN auth.organization a ON a.id = o.id WHERE o.id = ${first.organization.id}::uuid`,
    );
    expect(linked.rows).toStrictEqual([{ count: 1, name: organizationName }]);
    const membership = await db.execute<{ role: string }>(
      sql`SELECT role FROM auth.member WHERE organization_id = ${first.organization.id}`,
    );
    expect(membership.rows).toStrictEqual([{ role: 'owner' }]);

    const firstReset = await resetPasswordWith(
      tokenFromLink(first.setPasswordUrl),
      'operator-chosen-password',
    );
    expect({ status: firstReset.status }).toStrictEqual({ status: 200 });
    await resetRateLimits();
    const signedIn = await post('sign-in/email', { email, password: 'operator-chosen-password' });
    expect({ status: signedIn.status }).toStrictEqual({ status: 200 });

    const secondReset = await resetPasswordWith(
      tokenFromLink(second.setPasswordUrl),
      'operator-second-password',
    );
    expect({ status: secondReset.status }).toStrictEqual({ status: 200 });
    await resetRateLimits();
    const resigned = await post('sign-in/email', { email, password: 'operator-second-password' });
    expect({ status: resigned.status }).toStrictEqual({ status: 200 });
  },
);

test.skipIf(!dbUrl)(
  'create-admin refuses an email that already has a user and creates no organization',
  async () => {
    const { db } = fixture();
    const email = `found230c-outsider-${suffix}@example.test`;
    await signUpAs(email, 'outsider');
    const organizationName = `Found230c Outsider ${suffix}`;

    expectAdminError(
      await runAuthAdmin(
        ['create-admin', '--email', email, '--name', 'Outsider', '--org', organizationName],
        adminEnv(),
      ),
      'USER_EXISTS',
      `The email ${email} already has a user; run create-admin only for a new address.`,
    );

    const organizations = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth.organization WHERE name = ${organizationName}`,
    );
    expect(organizations.rows).toStrictEqual([{ count: 0 }]);
    const memberships = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth.member WHERE user_id = (SELECT id FROM auth."user" WHERE email = ${email})`,
    );
    expect(memberships.rows).toStrictEqual([{ count: 0 }]);
  },
);

test.skipIf(!dbUrl)('create-admin resumes a run interrupted after creating the user', async () => {
  const { db } = fixture();
  const email = `found230c-resume-${suffix}@example.test`;
  const organizationName = `Found230c Resume ${suffix}`;
  const orphanId = uuid();
  await db.execute(
    sql`INSERT INTO auth."user" (id, name, email) VALUES (${orphanId}, 'Interrupted', ${email})`,
  );

  const created = adminOutput(
    adminCreateOutputSchema,
    await runAuthAdmin(
      ['create-admin', '--email', email, '--name', 'Interrupted', '--org', organizationName],
      adminEnv(),
    ),
  );

  expect({ user: created.user.id, ...created.membership }).toStrictEqual({
    user: orphanId,
    role: 'owner',
  });
});

test.skipIf(!dbUrl)(
  'create-admin refuses a second user for an existing organization name',
  async () => {
    const { db } = fixture();
    const ownerEmail = `found230c-owned-owner-${suffix}@example.test`;
    const otherEmail = `found230c-owned-other-${suffix}@example.test`;
    const organizationName = `Found230c Owned ${suffix}`;
    adminOutput(
      adminCreateOutputSchema,
      await runAuthAdmin(
        ['create-admin', '--email', ownerEmail, '--name', 'Owner', '--org', organizationName],
        adminEnv(),
      ),
    );

    expectAdminError(
      await runAuthAdmin(
        ['create-admin', '--email', otherEmail, '--name', 'Other', '--org', organizationName],
        adminEnv(),
      ),
      'ORGANIZATION_EXISTS',
      `The organization ${organizationName} already exists; invite ${otherEmail} instead.`,
    );

    const organizations = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth.organization WHERE name = ${organizationName}`,
    );
    expect(organizations.rows).toStrictEqual([{ count: 1 }]);
    const memberships = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth.member WHERE organization_id = (SELECT id FROM auth.organization WHERE name = ${organizationName})`,
    );
    expect(memberships.rows).toStrictEqual([{ count: 1 }]);
  },
);

test.skipIf(!dbUrl)('create-admin reports a slug conflict for a different name', async () => {
  const { db } = fixture();
  const ownerEmail = `found230c-slug-owner-${suffix}@example.test`;
  const otherEmail = `found230c-slug-other-${suffix}@example.test`;
  const organizationName = `Found230c Slug ${suffix}`;
  const created = adminOutput(
    adminCreateOutputSchema,
    await runAuthAdmin(
      ['create-admin', '--email', ownerEmail, '--name', 'Owner', '--org', organizationName],
      adminEnv(),
    ),
  );

  expectAdminError(
    await runAuthAdmin(
      ['create-admin', '--email', otherEmail, '--name', 'Other', '--org', `${organizationName}!`],
      adminEnv(),
    ),
    'ORGANIZATION_SLUG_CONFLICT',
    `The slug ${created.organization.slug} already belongs to ${organizationName}.`,
  );

  const users = await db.execute<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM auth."user" WHERE email = ${otherEmail}`,
  );
  expect(users.rows).toStrictEqual([{ count: 0 }]);
});

test.skipIf(!dbUrl)('create-admin takes an explicit slug for a name without one', async () => {
  const email = `found230c-custom-slug-${suffix}@example.test`;
  const slug = `found230c-tokyo-${suffix}`;
  const created = adminOutput(
    adminCreateOutputSchema,
    await runAuthAdmin(
      [
        'create-admin',
        '--email',
        email,
        '--name',
        'Ada Admin',
        '--org',
        `Found230c 東京 ${suffix}`,
        '--slug',
        slug,
      ],
      adminEnv(),
    ),
  );
  expect(created.organization.slug).toBe(slug);
});

test.skipIf(!dbUrl)(
  'the operator invite refuses an existing member and an organization without an inviter',
  async () => {
    const { db } = fixture();
    const ownerEmail = `found230c-invite-owner2-${suffix}@example.test`;
    const created = adminOutput(
      adminCreateOutputSchema,
      await runAuthAdmin(
        [
          'create-admin',
          '--email',
          ownerEmail,
          '--name',
          'Owner',
          '--org',
          `Found230c Refuse ${suffix}`,
        ],
        adminEnv(),
      ),
    );

    expectAdminError(
      await runAuthAdmin(
        ['invite', '--org', created.organization.slug, '--email', ownerEmail, '--role', 'member'],
        adminEnv(),
      ),
      'ALREADY_MEMBER',
      `${ownerEmail} already belongs to ${created.organization.name}.`,
    );

    const orphan = await signUp('orphan-org');
    const organization = await createOrganizationFor(
      orphan.user.id,
      `Found230c Orphan ${suffix}`,
      `found230c-orphan-${suffix}`,
    );
    await db.execute(sql`DELETE FROM auth.member WHERE organization_id = ${organization.id}`);
    expectAdminError(
      await runAuthAdmin(
        [
          'invite',
          '--org',
          organization.id,
          '--email',
          `found230c-orphan-invitee-${suffix}@example.test`,
          '--role',
          'member',
        ],
        adminEnv(),
      ),
      'INVITER_NOT_FOUND',
      `${organization.name} has no owner or admin to attribute the invitation to.`,
    );
    const invitations = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth.invitation WHERE organization_id = ${organization.id}`,
    );
    expect(invitations.rows).toStrictEqual([{ count: 0 }]);
  },
);

test.skipIf(!dbUrl)('operator commands reject unknown and duplicate flags', async () => {
  const { db } = fixture();
  const email = `found230c-flags-${suffix}@example.test`;
  await signUpAs(email, 'flags');
  expectAdminError(
    await runAuthAdmin(['unlock', '--email', email, '--password', 'x'], adminEnv()),
    'INVALID_ARGUMENTS',
    `Unknown flag: --password. ${usage}`,
  );
  expectAdminError(
    await runAuthAdmin(['unlock', '--email', email, '--email', email], adminEnv()),
    'INVALID_ARGUMENTS',
    `Flag --email appears more than once. ${usage}`,
  );
  expectAdminError(
    await runAuthAdmin(['unlock', '--email', email, '--command', 'reset-link'], adminEnv()),
    'INVALID_ARGUMENTS',
    `Unknown flag: --command. ${usage}`,
  );
  const lockout = await db.execute<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM auth.account_lockout WHERE starts_with(normalized_email, ${`${email}\n`})`,
  );
  expect(lockout.rows).toStrictEqual([{ count: 0 }]);
});

test.skipIf(!dbUrl)(
  'the operator invites by CLI and the invitee accepts into the organization',
  async () => {
    const { db, builtInAuth } = fixture();
    const ownerEmail = `found230c-cli-owner-${suffix}@example.test`;
    const created = adminOutput(
      adminCreateOutputSchema,
      await runAuthAdmin(
        [
          'create-admin',
          '--email',
          ownerEmail,
          '--name',
          'CLI Owner',
          '--org',
          `Found230c CLI ${suffix}`,
        ],
        adminEnv(),
      ),
    );
    const inviteeEmail = `found230c-cli-invitee-${suffix}@example.test`;
    const invited = adminOutput(
      adminInviteOutputSchema,
      await runAuthAdmin(
        ['invite', '--org', created.organization.slug, '--email', inviteeEmail, '--role', 'admin'],
        adminEnv(),
      ),
    );
    expect(invited.organization).toStrictEqual(created.organization);
    expect(invited.invitation).toMatchObject({ email: inviteeEmail, role: 'admin' });
    expect(invited.acceptUrl).toBe(
      `${baseUrl}/accept-invitation?id=${encodeURIComponent(invited.invitation.id)}`,
    );

    // A re-invite creates a new id and cancels the old one, so a leaked id dies.
    const again = adminOutput(
      adminInviteOutputSchema,
      await runAuthAdmin(
        ['invite', '--org', created.organization.id, '--email', inviteeEmail, '--role', 'admin'],
        adminEnv(),
      ),
    );
    expect(again.invitation.id).not.toBe(invited.invitation.id);
    expect(again.acceptUrl).toBe(
      `${baseUrl}/accept-invitation?id=${encodeURIComponent(again.invitation.id)}`,
    );
    const previous = await db.execute<{ status: string }>(
      sql`SELECT status FROM auth.invitation WHERE id = ${invited.invitation.id}`,
    );
    expect(previous.rows).toStrictEqual([{ status: 'canceled' }]);

    const invitee = await signUpAs(inviteeEmail, 'cli-invitee');
    const stale = await post(
      'organization/accept-invitation',
      { invitationId: invited.invitation.id },
      { token: invitee.token },
    );
    expect({
      status: stale.status,
      code: errorResponseSchema.parse(stale.body).code,
    }).toStrictEqual({ status: 400, code: 'INVITATION_NOT_FOUND' });

    const accepted = await post(
      'organization/accept-invitation',
      { invitationId: again.invitation.id },
      { token: invitee.token },
    );
    expect({ status: accepted.status }).toStrictEqual({ status: 200 });
    expect(
      await builtInAuth.resolvePrincipal(new Headers({ authorization: `Bearer ${invitee.token}` })),
    ).toStrictEqual({
      actor: { kind: 'user', id: invitee.user.id },
      org_id: created.organization.id,
      organization_name: created.organization.name,
    });
    expect(await activeRole(invitee.token)).toStrictEqual({ status: 200, body: { role: 'admin' } });
  },
);

test.skipIf(!dbUrl)(
  'reset-link issues a working token, the old password stops working and older sessions end',
  async () => {
    const user = await signUp('reset-link');
    const sessionBefore = await fetch(`${origin}/api/auth/get-session`, {
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(await sessionBefore.json()).not.toBeNull();

    const reset = adminOutput(
      adminResetOutputSchema,
      await runAuthAdmin(['reset-link', '--email', user.user.email], adminEnv()),
    );
    expect(reset.email).toBe(user.user.email);
    expect(reset.resetUrl).toBe(
      `${baseUrl}/reset-password?token=${encodeURIComponent(tokenFromLink(reset.resetUrl))}`,
    );

    const token = tokenFromLink(reset.resetUrl);
    const { db: database } = fixture();
    // Stored only as base64url(SHA-256(identifier)), never as the token itself.
    const stored = await database.execute<{ identifier: string }>(
      sql`SELECT identifier FROM auth.verification WHERE identifier = ${createHash('sha256').update(`reset-password:${token}`).digest('base64url')} OR identifier LIKE ${`%${token}%`}`,
    );
    expect(stored.rows).toStrictEqual([
      {
        identifier: createHash('sha256').update(`reset-password:${token}`).digest('base64url'),
      },
    ]);

    const applied = await resetPasswordWith(token, 'freshly-reset-password');
    expect({ status: applied.status }).toStrictEqual({ status: 200 });
    const reused = await resetPasswordWith(token, 'reused-reset-password');
    expect({ status: reused.status }).toStrictEqual({ status: 400 });

    const sessionAfter = await fetch(`${origin}/api/auth/get-session`, {
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect({ status: sessionAfter.status, body: await sessionAfter.json() }).toStrictEqual({
      status: 200,
      body: null,
    });

    await resetRateLimits();
    const oldPassword = await post('sign-in/email', {
      email: user.user.email,
      password: 'correct horse battery staple',
    });
    expect({ status: oldPassword.status }).toStrictEqual({ status: 401 });
    await resetRateLimits();
    const newPassword = await post('sign-in/email', {
      email: user.user.email,
      password: 'freshly-reset-password',
    });
    expect({ status: newPassword.status }).toStrictEqual({ status: 200 });
  },
);

test.skipIf(!dbUrl)('browser password reset is disabled without a mail transport', async () => {
  const user = await signUp('browser-reset');
  await resetRateLimits();
  const response = await post('request-password-reset', { email: user.user.email });
  expect({
    status: response.status,
    code: errorResponseSchema.parse(response.body).code,
  }).toStrictEqual({ status: 400, code: 'RESET_PASSWORD_DISABLED' });
});

test.skipIf(!dbUrl)('unlock clears a lock created by five failed sign-ins', async () => {
  const user = await signUp('cli-unlock');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    expect({ status: (await badSignIn(user.user.email)).status }).toStrictEqual({ status: 401 });
  }
  expect({ status: (await goodSignIn(user.user.email)).status }).toStrictEqual({ status: 423 });

  const unlocked = adminOutput(
    adminUnlockOutputSchema,
    await runAuthAdmin(['unlock', '--email', user.user.email], adminEnv()),
  );
  expect(unlocked).toStrictEqual({
    command: 'unlock',
    email: user.user.email,
    unlocked: true,
  });
  expect({ status: (await goodSignIn(user.user.email)).status }).toStrictEqual({ status: 200 });
});

test.skipIf(!dbUrl)('operator commands fail with stable codes and a non-zero exit', async () => {
  const unknownEmail = `found230c-missing-${suffix}@example.test`;
  expectAdminError(await runAuthAdmin([], {}), 'MISSING_COMMAND', usage);
  expectAdminError(
    await runAuthAdmin(['nonsense'], adminEnv()),
    'UNKNOWN_COMMAND',
    `Unknown command: nonsense. ${usage}`,
  );
  expectAdminError(
    await runAuthAdmin(
      ['create-admin', '--email', unknownEmail, '--name', 'Nobody', '--org', 'Nowhere'],
      {},
    ),
    'MISSING_ENV',
    'Set AUTH_DATABASE_URL, BETTER_AUTH_SECRET, BETTER_AUTH_URL to run the operator commands.',
  );
  expectAdminError(
    await runAuthAdmin(['unlock', '--email', unknownEmail], adminEnv(roleUrl(url, 'malm_api'))),
    'AUTH_ROLE_REQUIRED',
    'This service requires its restricted database role (malm_auth).',
  );
  expectAdminError(
    await runAuthAdmin(
      ['invite', '--org', `missing-${suffix}`, '--email', unknownEmail, '--role', 'member'],
      adminEnv(),
    ),
    'ORGANIZATION_NOT_FOUND',
    `No organization matches missing-${suffix}.`,
  );
  expectAdminError(
    await runAuthAdmin(['reset-link', '--email', unknownEmail], adminEnv()),
    'USER_NOT_FOUND',
    `No user matches ${unknownEmail}.`,
  );
  expectAdminError(
    await runAuthAdmin(['unlock', '--email', unknownEmail], adminEnv()),
    'USER_NOT_FOUND',
    `No user matches ${unknownEmail}.`,
  );
  expectAdminError(
    await runAuthAdmin(
      ['invite', '--org', 'anything', '--email', unknownEmail, '--role', 'owner'],
      adminEnv(),
    ),
    'INVALID_ARGUMENT',
    'The role must be member or admin.',
  );

  const cli = (command: string[]) =>
    execFileSync(process.execPath, ['--import', 'tsx', 'src/auth/built-in/admin.ts', ...command], {
      cwd: resolve('apps/api'),
      env: { ...process.env, ...adminEnv() },
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 60_000,
    });

  let failure: z.infer<typeof execFileFailureSchema> = {};
  try {
    cli(['unlock', '--email', unknownEmail]);
  } catch (error) {
    failure = execFileFailureSchema.parse(error);
  }
  expect(failure.status).toBe(1);
  const lines = (failure.stderr ?? '').trim().split('\n');
  expect(lines).toHaveLength(1);
  expect(adminErrorSchema.parse(JSON.parse(lines[0] ?? ''))).toStrictEqual({
    code: 'USER_NOT_FOUND',
    message: `No user matches ${unknownEmail}.`,
  });

  const known = await signUp('cli-one-line');
  const stdout = cli(['unlock', '--email', known.user.email]);
  const outputLines = stdout.trim().split('\n');
  expect(outputLines).toHaveLength(1);
  expect(adminUnlockOutputSchema.parse(JSON.parse(outputLines[0] ?? ''))).toStrictEqual({
    command: 'unlock',
    email: known.user.email,
    unlocked: true,
  });
});
