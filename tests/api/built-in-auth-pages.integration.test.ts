import { expect, test } from 'vitest';
import {
  adminCreateOutputSchema,
  adminResetOutputSchema,
  pageInvitationListSchema,
  pageMemberListSchema,
  pageOrganizationListSchema,
  pageRemovedMemberSchema,
} from './built-in-auth.schema.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { ORG_NOT_SELECTED } from '../../apps/api/src/auth/built-in/index.ts';
import { runAuthAdmin } from '../../apps/api/src/auth/built-in/admin.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useBuiltInAuthServer,
  suffix,
  fixture,
  cookieHeader,
  resetRateLimits,
  signUpAs,
  createOrganizationFor,
  adminEnv,
  adminOutput,
  tokenFromLink,
  pageRequest,
  signInForPage,
  fetchPage,
  inviteWithOperator,
  registerFromInvitation,
  acceptForPage,
} from './built-in-auth.fixture.ts';

useBuiltInAuthServer();

/** An organization whose owner invited and accepted exactly one member. */
const organizationWithMember = async (label: string) => {
  const owner = await signUpAs(`found230e-${label}-owner-${suffix}@example.test`, `${label}-owner`);
  const ownerCookie = await signInForPage(owner.user.email);
  const organization = await createOrganizationFor(
    owner.user.id,
    `Found230e ${label} ${suffix}`,
    `found230e-${label}-${suffix}`,
  );
  const email = `found230e-${label}-member-${suffix}@example.test`;
  const invitation = await inviteWithOperator(organization.id, email);
  const member = await registerFromInvitation(invitation.invitation.id, `${label}-member`);
  return { owner, ownerCookie, organization, email, member, invitation };
};

test.skipIf(!dbUrl)(
  'the built-in pages send one strict policy and a fresh nonce per response',
  async () => {
    const pages = [
      { path: '/device', title: 'Approve Malm CLI login' },
      { path: '/sign-in', title: 'Sign in to Malm' },
      { path: '/reset-password?token=page-token', title: 'Set a new password' },
      { path: '/accept-invitation?id=page-invitation', title: 'Accept your invitation' },
      { path: '/members', title: 'Organization members' },
    ];
    for (const page of pages) {
      const { response, html } = await fetchPage(page.path);
      const csp = response.headers.get('content-security-policy') ?? '';
      const nonce = /'nonce-([^']+)'/u.exec(csp)?.[1];
      if (!nonce) {
        throw new Error(`No CSP nonce for ${page.path}: ${csp}`);
      }
      expect({
        path: page.path,
        status: response.status,
        contentType: response.headers.get('content-type'),
        cacheControl: response.headers.get('cache-control'),
        frameOptions: response.headers.get('x-frame-options'),
        referrerPolicy: response.headers.get('referrer-policy'),
        contentTypeOptions: response.headers.get('x-content-type-options'),
      }).toStrictEqual({
        path: page.path,
        status: 200,
        contentType: 'text/html; charset=utf-8',
        cacheControl: 'no-store',
        frameOptions: 'DENY',
        referrerPolicy: 'no-referrer',
        contentTypeOptions: 'nosniff',
      });
      expect(csp).toStrictEqual(
        [
          "default-src 'none'",
          `script-src 'nonce-${nonce}'`,
          `style-src 'nonce-${nonce}'`,
          "connect-src 'self'",
          "form-action 'self'",
          "base-uri 'none'",
          "frame-ancestors 'none'",
        ].join('; '),
      );
      expect(html).toContain(`<title>${page.title}</title>`);
      expect(html).toContain(`<style nonce="${nonce}">`);
      expect(html).toContain(`<script nonce="${nonce}">`);
      expect(html).toContain('role="status" aria-live="polite"');
      expect(html).toContain('<label');
      const second = await fetchPage(page.path);
      expect(second.response.headers.get('content-security-policy')).not.toContain(nonce);
    }
  },
);

test.skipIf(!dbUrl)(
  'each page renders its own forms and the invitation-only sign-up rule',
  async () => {
    const signIn = await fetchPage('/sign-in');
    expect(signIn.html).toContain('id="sign-in-form"');
    expect(signIn.html).toContain('id="sign-out-button"');
    expect(signIn.html).toContain('Open its link to create your account.');
    expect(signIn.html).not.toContain('id="sign-up-form"');

    const reset = await fetchPage('/reset-password');
    expect(reset.html).toContain('id="reset-form"');
    expect(reset.html).toContain('id="new-password"');
    expect(reset.html).toContain('id="confirm-password"');
    expect(reset.html).toContain('This link is invalid or has expired');

    const invitation = await fetchPage('/accept-invitation');
    expect(invitation.html).toContain('id="accept-button"');
    expect(invitation.html).toContain('id="decline-button"');
    expect(invitation.html).toContain('id="sign-up-form"');
    expect(invitation.html).toContain('This invitation belongs to another account');

    const members = await fetchPage('/members');
    expect(members.html).toContain('<caption>Members</caption>');
    expect(members.html).toContain('id="organization-select"');
    expect(members.html).toContain('id="sign-out-button"');
    expect(members.html).toContain('Ask your organization admin for an invitation');
  },
);

test.skipIf(!dbUrl)(
  'the create-admin link sets the first owner password on /reset-password and signs in',
  async () => {
    const email = `found230e-first-admin-${suffix}@example.test`;
    const organizationName = `Found230e First Admin ${suffix}`;
    const created = adminOutput(
      adminCreateOutputSchema,
      await runAuthAdmin(
        ['create-admin', '--email', email, '--name', 'First Admin', '--org', organizationName],
        adminEnv(),
      ),
    );
    const link = new URL(created.setPasswordUrl);
    expect({
      pathname: link.pathname,
      hasToken: link.searchParams.get('token') !== null,
    }).toStrictEqual({ pathname: '/reset-password', hasToken: true });

    await resetRateLimits();
    const reset = await pageRequest('/api/auth/reset-password', {
      method: 'POST',
      body: {
        newPassword: 'first-admin-password',
        token: tokenFromLink(created.setPasswordUrl),
      },
    });
    expect({ status: reset.status, body: reset.body }).toStrictEqual({
      status: 200,
      body: { status: true },
    });

    await resetRateLimits();
    const signedIn = await pageRequest('/api/auth/sign-in/email', {
      method: 'POST',
      body: { email, password: 'first-admin-password' },
    });
    expect({ status: signedIn.status }).toStrictEqual({ status: 200 });
    const organizations = await pageRequest('/api/auth/organization/list', {
      cookie: cookieHeader(signedIn.cookies),
    });
    expect({
      status: organizations.status,
      organizations: pageOrganizationListSchema.parse(organizations.body),
    }).toStrictEqual({
      status: 200,
      organizations: [{ id: created.organization.id, name: organizationName }],
    });
  },
);

test.skipIf(!dbUrl)(
  'an invited user creates an account through the invitation and is listed as a member',
  async () => {
    await resetRateLimits();
    const owner = await signUpAs(`found230e-invite-owner-${suffix}@example.test`, 'invite-owner');
    const ownerCookie = await signInForPage(owner.user.email);
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found230e Invite ${suffix}`,
      `found230e-invite-${suffix}`,
    );
    const email = `found230e-invitee-${suffix}@example.test`;
    const invitation = await inviteWithOperator(organization.id, email);
    const invitee = await registerFromInvitation(invitation.invitation.id, 'invitee');
    expect(invitee.user.email).toBe(email);

    const listed = await pageRequest(
      `/api/auth/organization/list-members?organizationId=${encodeURIComponent(organization.id)}`,
      { cookie: invitee.cookie },
    );
    const members = pageMemberListSchema.parse(listed.body);
    expect({
      status: listed.status,
      total: members.total,
      emails: members.members.map((member) => member.user.email).sort(),
    }).toStrictEqual({
      status: 200,
      total: 2,
      emails: [owner.user.email, email].sort(),
    });

    const pending = await pageRequest(
      `/api/auth/organization/list-invitations?organizationId=${encodeURIComponent(organization.id)}`,
      { cookie: ownerCookie },
    );
    expect({
      status: pending.status,
      pending: pageInvitationListSchema
        .parse(pending.body)
        .filter((item) => item.status === 'pending')
        .map((item) => item.email),
    }).toStrictEqual({ status: 200, pending: [] });
  },
);

test.skipIf(!dbUrl)(
  'an invitation for another signed-in email is refused and stays pending',
  async () => {
    await resetRateLimits();
    const owner = await signUpAs(`found230e-wrong-owner-${suffix}@example.test`, 'wrong-owner');
    const ownerCookie = await signInForPage(owner.user.email);
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found230e Wrong ${suffix}`,
      `found230e-wrong-${suffix}`,
    );
    const invitedEmail = `found230e-wrong-invited-${suffix}@example.test`;
    const invitation = await inviteWithOperator(organization.id, invitedEmail);
    await signUpAs(invitedEmail, 'wrong-invited');
    const invitedCookie = await signInForPage(invitedEmail);
    const outsider = await signUpAs(
      `found230e-wrong-outsider-${suffix}@example.test`,
      'wrong-outsider',
    );
    const outsiderCookie = await signInForPage(outsider.user.email);

    const refusedGet = await pageRequest(
      `/api/auth/organization/get-invitation?id=${encodeURIComponent(invitation.invitation.id)}`,
      { cookie: outsiderCookie },
    );
    expect({ status: refusedGet.status, body: refusedGet.body }).toStrictEqual({
      status: 403,
      body: {
        message: 'You are not the recipient of the invitation',
        code: 'YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION',
      },
    });

    const refusedAccept = await acceptForPage(invitation.invitation.id, outsiderCookie);
    expect({ status: refusedAccept.status, body: refusedAccept.body }).toStrictEqual({
      status: 403,
      body: {
        message: 'You are not the recipient of the invitation',
        code: 'YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION',
      },
    });

    const pending = await pageRequest(
      `/api/auth/organization/list-invitations?organizationId=${encodeURIComponent(organization.id)}`,
      { cookie: ownerCookie },
    );
    expect({
      status: pending.status,
      invitations: pageInvitationListSchema.parse(pending.body).map((item) => item.email),
    }).toStrictEqual({ status: 200, invitations: [invitedEmail] });

    expect({
      status: (await acceptForPage(invitation.invitation.id, invitedCookie)).status,
    }).toStrictEqual({ status: 200 });
  },
);

test.skipIf(!dbUrl)(
  'an admin removes a member from the members page and the member loses access',
  async () => {
    const { builtInAuth } = fixture();
    await resetRateLimits();
    const { ownerCookie, organization, email, member } = await organizationWithMember('remove');

    const listed = await pageRequest(
      `/api/auth/organization/list-members?organizationId=${encodeURIComponent(organization.id)}`,
      { cookie: ownerCookie },
    );
    const members = pageMemberListSchema.parse(listed.body);
    const target = members.members.find((item) => item.user.email === email);
    if (!target) {
      throw new Error('The invited member was not listed.');
    }

    const removed = await pageRequest('/api/auth/organization/remove-member', {
      method: 'POST',
      cookie: ownerCookie,
      body: { memberIdOrEmail: target.id, organizationId: organization.id },
    });
    const removedBody = pageRemovedMemberSchema.parse(removed.body);
    expect({
      status: removed.status,
      member: {
        userId: removedBody.member.userId,
        organizationId: removedBody.member.organizationId,
        role: removedBody.member.role,
      },
    }).toStrictEqual({
      status: 200,
      member: { userId: member.user.id, organizationId: organization.id, role: 'member' },
    });

    await expect(
      builtInAuth.resolvePrincipal(new Headers({ cookie: member.cookie })),
    ).rejects.toMatchObject({ status: 403, code: ORG_NOT_SELECTED });

    const next = await pageRequest(
      `/api/auth/organization/list-members?organizationId=${encodeURIComponent(organization.id)}`,
      { cookie: member.cookie },
    );
    expect({ status: next.status, body: next.body }).toStrictEqual({
      status: 403,
      body: {
        message: 'You are not a member of this organization',
        code: 'YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION',
      },
    });
  },
);

test.skipIf(!dbUrl)('a member cannot remove another member', async () => {
  await resetRateLimits();
  const owner = await signUpAs(`found230e-readonly-owner-${suffix}@example.test`, 'readonly-owner');
  const ownerCookie = await signInForPage(owner.user.email);
  const organization = await createOrganizationFor(
    owner.user.id,
    `Found230e Readonly ${suffix}`,
    `found230e-readonly-${suffix}`,
  );
  const firstEmail = `found230e-readonly-first-${suffix}@example.test`;
  const secondEmail = `found230e-readonly-second-${suffix}@example.test`;
  const firstInvitation = await inviteWithOperator(organization.id, firstEmail);
  const secondInvitation = await inviteWithOperator(organization.id, secondEmail);
  const first = await registerFromInvitation(firstInvitation.invitation.id, 'readonly-first');
  await registerFromInvitation(secondInvitation.invitation.id, 'readonly-second');

  const listed = await pageRequest(
    `/api/auth/organization/list-members?organizationId=${encodeURIComponent(organization.id)}`,
    { cookie: first.cookie },
  );
  const target = pageMemberListSchema
    .parse(listed.body)
    .members.find((item) => item.user.email === secondEmail);
  if (!target) {
    throw new Error('The second member was not listed.');
  }

  const refused = await pageRequest('/api/auth/organization/remove-member', {
    method: 'POST',
    cookie: first.cookie,
    body: { memberIdOrEmail: target.id, organizationId: organization.id },
  });
  expect({ status: refused.status, body: refused.body }).toStrictEqual({
    status: 401,
    body: {
      message: 'You are not allowed to delete this member',
      code: 'YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_MEMBER',
    },
  });

  const stillThere = await pageRequest(
    `/api/auth/organization/list-members?organizationId=${encodeURIComponent(organization.id)}`,
    { cookie: ownerCookie },
  );
  expect({
    status: stillThere.status,
    total: pageMemberListSchema.parse(stillThere.body).total,
  }).toStrictEqual({ status: 200, total: 3 });
});

test.skipIf(!dbUrl)(
  'a foreign origin is refused on register, accept, remove and reset, and the reset token still works',
  async () => {
    await resetRateLimits();
    const foreignRegister = await pageRequest('/api/auth/invitation/register', {
      method: 'POST',
      origin: 'https://evil.example',
      body: {
        invitationId: 'origin-probe',
        name: 'Origin Probe',
        password: 'origin-probe-password',
      },
    });
    expect({ status: foreignRegister.status, body: foreignRegister.body }).toStrictEqual({
      status: 403,
      body: { message: 'Invalid origin', code: 'INVALID_ORIGIN' },
    });

    const owner = await signUpAs(`found230e-origin-owner-${suffix}@example.test`, 'origin-owner');
    const ownerCookie = await signInForPage(owner.user.email);
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found230e Foreign Origin ${suffix}`,
      `found230e-foreign-origin-${suffix}`,
    );
    const email = `found230e-origin-member-${suffix}@example.test`;
    const invitation = await inviteWithOperator(organization.id, email);
    await signUpAs(email, 'origin-member');
    const memberCookie = await signInForPage(email);

    const foreignAccept = await pageRequest('/api/auth/organization/accept-invitation', {
      method: 'POST',
      cookie: memberCookie,
      origin: 'https://evil.example',
      body: { invitationId: invitation.invitation.id },
    });
    expect({ status: foreignAccept.status, body: foreignAccept.body }).toStrictEqual({
      status: 403,
      body: { message: 'Invalid origin', code: 'INVALID_ORIGIN' },
    });
    expect({
      status: (await acceptForPage(invitation.invitation.id, memberCookie)).status,
    }).toStrictEqual({ status: 200 });

    const listed = await pageRequest(
      `/api/auth/organization/list-members?organizationId=${encodeURIComponent(organization.id)}`,
      { cookie: ownerCookie },
    );
    const target = pageMemberListSchema
      .parse(listed.body)
      .members.find((item) => item.user.email === email);
    if (!target) {
      throw new Error('The invited member was not listed.');
    }
    const foreignRemove = await pageRequest('/api/auth/organization/remove-member', {
      method: 'POST',
      cookie: ownerCookie,
      origin: 'https://evil.example',
      body: { memberIdOrEmail: target.id, organizationId: organization.id },
    });
    expect({ status: foreignRemove.status, body: foreignRemove.body }).toStrictEqual({
      status: 403,
      body: { message: 'Invalid origin', code: 'INVALID_ORIGIN' },
    });
    const stillMember = await pageRequest(
      `/api/auth/organization/list-members?organizationId=${encodeURIComponent(organization.id)}`,
      { cookie: ownerCookie },
    );
    expect({
      status: stillMember.status,
      total: pageMemberListSchema.parse(stillMember.body).total,
    }).toStrictEqual({ status: 200, total: 2 });

    const resetLink = adminOutput(
      adminResetOutputSchema,
      await runAuthAdmin(['reset-link', '--email', email], adminEnv()),
    );
    const token = tokenFromLink(resetLink.resetUrl);
    await resetRateLimits();
    const foreignReset = await pageRequest('/api/auth/reset-password', {
      method: 'POST',
      cookie: memberCookie,
      origin: 'https://evil.example',
      body: { newPassword: 'origin-reset-password', token },
    });
    expect({ status: foreignReset.status, body: foreignReset.body }).toStrictEqual({
      status: 403,
      body: { message: 'Invalid origin', code: 'INVALID_ORIGIN' },
    });

    // Without a session cookie Better Auth does not run its origin check on
    // reset-password; the one-time token is the proof, as the brief records.
    await resetRateLimits();
    const tokenless = await pageRequest('/api/auth/reset-password', {
      method: 'POST',
      body: { newPassword: 'origin-reset-password' },
    });
    expect({ status: tokenless.status, body: tokenless.body }).toStrictEqual({
      status: 400,
      body: { message: 'Invalid token', code: 'INVALID_TOKEN' },
    });
    await resetRateLimits();
    const trustedReset = await pageRequest('/api/auth/reset-password', {
      method: 'POST',
      body: { newPassword: 'origin-reset-password', token },
    });
    expect({ status: trustedReset.status, body: trustedReset.body }).toStrictEqual({
      status: 200,
      body: { status: true },
    });
  },
);

test.skipIf(!dbUrl)(
  'the page routes keep query tokens and invitation ids out of the log',
  async () => {
    const { runtime } = fixture();
    const lines: string[] = [];
    const logged = await buildServers({
      ...unusedBuiltIn,
      pool: runtime,
      logger: {
        level: 'info',
        stream: {
          write: (line: string) => {
            lines.push(line);
          },
        },
      },
      builtInAuth: { handler: () => Promise.resolve(new Response('{}')) },
    });
    try {
      const marker = `ZZPAGELOG${suffix}`;
      for (const path of [
        `/sign-in?token=${marker}`,
        `/reset-password?token=${marker}`,
        `/accept-invitation?id=${marker}`,
        `/members?invitation=${marker}`,
      ]) {
        const response = await logged.publicApi.inject({ method: 'GET', url: path });
        expect({ path, status: response.statusCode }).toStrictEqual({ path, status: 200 });
      }
      await logged.publicApi.inject({
        method: 'GET',
        url: `/api/auth/organization/get-invitation?id=${marker}`,
      });
      await logged.publicApi.inject({
        method: 'POST',
        url: '/api/auth/reset-password',
        headers: { 'content-type': 'application/json' },
        payload: { token: marker, newPassword: 'log-probe-password' },
      });
      const logs = lines.join('\n');
      expect(logs).toContain('/reset-password');
      expect(logs).toContain('/accept-invitation');
      expect(logs).toContain('/api/auth/*');
      expect(logs).not.toContain(marker);
    } finally {
      await logged.publicApi.close();
      await logged.privateApi.close();
      await logged.telemetry.shutdown();
    }
  },
);
