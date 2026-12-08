import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  activeRoleResponseSchema,
  adminCreateOutputSchema,
  apiErrorBodySchema,
  adminResetOutputSchema,
  errorResponseSchema,
  invitationResponseSchema,
} from './built-in-auth.schema.ts';
import { runAuthAdmin } from '../../apps/api/src/auth/built-in/admin.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useBuiltInAuthServer,
  suffix,
  origin,
  fixture,
  post,
  resetRateLimits,
  signUpAs,
  signUp,
  createOrganizationFor,
  adminEnv,
  adminOutput,
  tokenFromLink,
  inviteWithOperator,
  resetPasswordWith,
  setActiveOrganization,
  cliPairFor,
  cliCredential,
  productOrganizationId,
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
  'an invitation lasts 48 hours, a reset token one hour, and each is refused once expired',
  async () => {
    const { db } = fixture();
    const created = adminOutput(
      adminCreateOutputSchema,
      await runAuthAdmin(
        [
          'create-admin',
          '--email',
          `limits-life-owner-${suffix}@example.test`,
          '--name',
          'Lifetime Owner',
          '--org',
          `Limits Lifetime ${suffix}`,
        ],
        adminEnv(),
      ),
    );
    const inviteeEmail = `limits-life-invitee-${suffix}@example.test`;
    const invited = await inviteWithOperator(created.organization.id, inviteeEmail);
    const invitationLifetime = await db.execute<{ seconds: number }>(
      sql`SELECT round(extract(epoch FROM expires_at - created_at))::int AS seconds
        FROM auth.invitation WHERE id = ${invited.invitation.id}`,
    );
    expect(invitationLifetime.rows).toStrictEqual([{ seconds: 48 * 60 * 60 }]);

    await db.execute(
      sql`UPDATE auth.invitation SET expires_at = ${new Date(Date.now() - 1000)} WHERE id = ${invited.invitation.id}`,
    );
    const invitee = await signUpAs(inviteeEmail, 'life-invitee');
    const lateAccept = await post(
      'organization/accept-invitation',
      { invitationId: invited.invitation.id },
      { token: invitee.token },
    );
    expect({
      status: lateAccept.status,
      code: errorResponseSchema.parse(lateAccept.body).code,
    }).toStrictEqual({ status: 400, code: 'INVITATION_NOT_FOUND' });

    const reset = adminOutput(
      adminResetOutputSchema,
      await runAuthAdmin(['reset-link', '--email', inviteeEmail], adminEnv()),
    );
    expect(reset.expiresInSeconds).toBe(60 * 60);
    const token = tokenFromLink(reset.resetUrl);
    const identifier = createHash('sha256').update(`reset-password:${token}`).digest('base64url');
    const resetLifetime = await db.execute<{ seconds: number }>(
      sql`SELECT round(extract(epoch FROM expires_at - created_at))::int AS seconds
        FROM auth.verification WHERE identifier = ${identifier}`,
    );
    expect(resetLifetime.rows).toStrictEqual([{ seconds: 60 * 60 }]);

    await db.execute(
      sql`UPDATE auth.verification SET expires_at = ${new Date(Date.now() - 1000)} WHERE identifier = ${identifier}`,
    );
    const lateReset = await resetPasswordWith(token, 'too-late-password');
    expect({
      status: lateReset.status,
      code: errorResponseSchema.parse(lateReset.body).code,
    }).toStrictEqual({ status: 400, code: 'INVALID_TOKEN' });
    await resetRateLimits();
    const oldPassword = await post('sign-in/email', {
      email: inviteeEmail,
      password: 'correct horse battery staple',
    });
    expect({ status: oldPassword.status }).toStrictEqual({ status: 200 });
  },
);

test.skipIf(!dbUrl)(
  'owner, admin and member roles gate invite, remove, reset and API keys, and an admin cannot remove an owner',
  async () => {
    const owner = await signUp('matrix-owner');
    const org = await createOrganizationFor(
      owner.user.id,
      `Limits Matrix ${suffix}`,
      `limits-matrix-${suffix}`,
    );
    await setActiveOrganization(owner.token, org.id);
    const productId = await productOrganizationId(org.id);
    expect.assert(productId);

    const join = async (label: string, role: 'admin' | 'member') => {
      const email = `limits-${label}-${suffix}@example.test`;
      const invited = await post(
        'organization/invite-member',
        { organizationId: org.id, email, role },
        { token: owner.token },
      );
      expect({ status: invited.status }).toStrictEqual({ status: 200 });
      const user = await signUpAs(email, label);
      const accepted = await post(
        'organization/accept-invitation',
        { invitationId: invitationResponseSchema.parse(invited.body).id },
        { token: user.token },
      );
      expect({ status: accepted.status }).toStrictEqual({ status: 200 });
      await setActiveOrganization(user.token, org.id);
      return { email, ...user };
    };
    const admin = await join('matrix-admin', 'admin');
    const member = await join('matrix-member', 'member');
    const [victimOne, victimTwo, victimThree] = await Promise.all([
      join('matrix-victim-one', 'member'),
      join('matrix-victim-two', 'member'),
      join('matrix-victim-three', 'member'),
    ]);

    const attempt = async (actor: { token: string }, victim: { email: string }, tag: string) => {
      const pair = await cliPairFor(actor.token, org.id);
      const key = await fetch(`${origin}/v1/orgs/${productId}/api-keys`, {
        method: 'POST',
        headers: { ...cliCredential(pair.access_token), 'content-type': 'application/json' },
        body: JSON.stringify({ name: `matrix ${tag}` }),
      });
      const invite = await post(
        'organization/invite-member',
        {
          organizationId: org.id,
          email: `limits-invitee-${tag}-${suffix}@example.test`,
          role: 'member',
        },
        { token: actor.token },
      );
      // Reset links come only from the operator CLI; no organization role can request one.
      const reset = await post(
        'request-password-reset',
        { email: victim.email },
        { token: actor.token },
      );
      const remove = await post(
        'organization/remove-member',
        { memberIdOrEmail: victim.email, organizationId: org.id },
        { token: actor.token },
      );
      const code = (body: unknown) => errorResponseSchema.safeParse(body).data?.code;
      return {
        apiKey: {
          status: key.status,
          code: apiErrorBodySchema.safeParse(await key.json()).data?.error.code,
        },
        invite: { status: invite.status, code: code(invite.body) },
        reset: { status: reset.status, code: code(reset.body) },
        remove: { status: remove.status, code: code(remove.body) },
      };
    };

    expect(await attempt(member, victimOne, 'member')).toStrictEqual({
      apiKey: { status: 403, code: 'ORG_ADMIN_REQUIRED' },
      invite: { status: 403, code: 'YOU_ARE_NOT_ALLOWED_TO_INVITE_USERS_TO_THIS_ORGANIZATION' },
      reset: { status: 400, code: 'RESET_PASSWORD_DISABLED' },
      remove: { status: 401, code: 'YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_MEMBER' },
    });
    expect(await attempt(admin, victimTwo, 'admin')).toStrictEqual({
      apiKey: { status: 201, code: undefined },
      invite: { status: 200, code: undefined },
      reset: { status: 400, code: 'RESET_PASSWORD_DISABLED' },
      remove: { status: 200, code: undefined },
    });
    expect(await attempt(owner, victimThree, 'owner')).toStrictEqual({
      apiKey: { status: 201, code: undefined },
      invite: { status: 200, code: undefined },
      reset: { status: 400, code: 'RESET_PASSWORD_DISABLED' },
      remove: { status: 200, code: undefined },
    });

    const removeOwner = await post(
      'organization/remove-member',
      { memberIdOrEmail: owner.user.email, organizationId: org.id },
      { token: admin.token },
    );
    expect({
      status: removeOwner.status,
      code: errorResponseSchema.parse(removeOwner.body).code,
    }).toStrictEqual({
      status: 400,
      code: 'YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER',
    });
    const ownerRole = await activeRole(owner.token);
    expect(ownerRole).toStrictEqual({ status: 200, body: { role: 'owner' } });

    const { db } = fixture();
    const remaining = await db.execute<{ email: string }>(
      sql`SELECT u.email FROM auth.member m JOIN auth.user u ON u.id = m.user_id
        WHERE m.organization_id = ${org.id} ORDER BY u.email`,
    );
    expect(remaining.rows).toStrictEqual(
      [admin, member, owner.user, victimOne]
        .map(({ email }) => ({ email }))
        .sort((left, right) => left.email.localeCompare(right.email)),
    );
    // Invitations made in the app use the plugin's lifetime, not the operator CLI's.
    const httpLifetimes = await db.execute<{ seconds: number }>(
      sql`SELECT DISTINCT round(extract(epoch FROM expires_at - created_at))::int AS seconds
        FROM auth.invitation WHERE organization_id = ${org.id}`,
    );
    expect(httpLifetimes.rows).toStrictEqual([{ seconds: 48 * 60 * 60 }]);
  },
);
