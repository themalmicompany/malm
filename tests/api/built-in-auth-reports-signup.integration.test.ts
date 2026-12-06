import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { createObjectStore } from '@malm/object-storage';
import type * as ControllerExecutionService from '../../apps/api/src/evals/results/controller-execution.ts';
import { errorResponseSchema, signUpResponseSchema } from './built-in-auth.schema.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { frameContentSecurityPolicy } from '../../apps/api/src/evals/results/http/interactive-report.ts';
import { readerHeaders } from '../../apps/api/src/evals/results/http/reader-page.ts';
import { reportBrowserAccess } from '../../apps/api/src/auth/built-in/browser-session.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useBuiltInAuthServer,
  baseUrl,
  suffix,
  fixture,
  post,
  cookieHeader,
  resetRateLimits,
  signUpAs,
  createOrganizationFor,
  pageRequest,
  signInForPage,
  inviteWithOperator,
  registerFromInvitation,
  acceptForPage,
} from './built-in-auth.fixture.ts';

const reportMocks = vi.hoisted(() => ({
  readControllerExecutionResultRow: vi.fn(),
}));
// The report bytes and result row are not the subject here: session resolution,
// membership and the sign-in redirect are real, while the loader stays a fixture.
vi.mock('../../apps/api/src/evals/results/controller-execution.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ControllerExecutionService>()),
  readControllerExecutionResultRow: reportMocks.readControllerExecutionResultRow,
}));

useBuiltInAuthServer();

test.skipIf(!dbUrl)(
  'a built-in browser session opens a report, redirects anonymous visitors and keeps other tenants at 404',
  async () => {
    const { runtime, builtInAuth } = fixture();
    const bucket = 'found230e-report-bucket';
    const evaluation = uuid();
    const execution = uuid();
    const revision = 'b'.repeat(64);
    const html = '<!doctype html><p>interactive report</p>';
    const file = {
      path: 'interactive-report.html',
      bytes: Buffer.byteLength(html),
      sha256: createHash('sha256').update(html).digest('hex'),
    };
    const row = {
      scope: {
        org_id: uuid(),
        evaluation_id: evaluation,
        execution_id: execution,
        request_id: uuid(),
      },
      ref: { key: 'fixture', bytes: 128, sha256: revision },
      prefix: 'fixture/prefix',
    };
    const store = createObjectStore({
      endpoint: 'http://127.0.0.1:9000',
      region: 'fixture',
      accessKeyId: 'fixture',
      secretAccessKey: 'fixture',
    });
    reportMocks.readControllerExecutionResultRow.mockResolvedValue(row);
    vi.spyOn(store, 'readJson').mockResolvedValue(file);
    vi.spyOn(store, 'readVerified').mockResolvedValue(Readable.from(Buffer.from(html)));
    const browserReport = reportBrowserAccess({
      baseUrl,
      session: builtInAuth.browserSession(),
      hasOrganization: builtInAuth.hasOrganization,
    });
    expect.assert(browserReport);
    const reportServers = await buildServers({
      ...unusedBuiltIn,
      pool: runtime,
      storage: { store, bucket },
      builtInAuth: {
        handler: builtInAuth.handler,
        signInOrigins: [baseUrl],
      },
      browserReport,
    });
    try {
      const reportOrigin = await reportServers.publicApi.listen({ host: '127.0.0.1', port: 0 });
      const ownerA = await signUpAs(`found230e-reports-a-${suffix}@example.test`, 'reports-a');
      const organizationA = await createOrganizationFor(
        ownerA.user.id,
        `Found230e Reports A ${suffix}`,
        `found230e-reports-a-${suffix}`,
      );
      const ownerB = await signUpAs(`found230e-reports-b-${suffix}@example.test`, 'reports-b');
      await createOrganizationFor(
        ownerB.user.id,
        `Found230e Reports B ${suffix}`,
        `found230e-reports-b-${suffix}`,
      );
      const reportPath = `/v1/orgs/${organizationA.id}/evaluations/${evaluation}/executions/${execution}/reports/${revision}`;
      const reportLink = `${baseUrl}${reportPath}`;
      const cookieA = await signInForPage(ownerA.user.email);
      const cookieB = await signInForPage(ownerB.user.email);

      const anonymous = await fetch(`${reportOrigin}${reportPath}`, { redirect: 'manual' });
      const location = new URL(anonymous.headers.get('location') ?? '');
      expect({
        status: anonymous.status,
        origin: location.origin,
        pathname: location.pathname,
        redirect_url: location.searchParams.get('redirect_url'),
      }).toStrictEqual({
        status: 302,
        origin: baseUrl,
        pathname: '/sign-in',
        redirect_url: reportLink,
      });

      const member = await fetch(`${reportOrigin}${reportPath}`, { headers: { cookie: cookieA } });
      expect({ status: member.status, body: await member.text() }).toStrictEqual({
        status: 200,
        body: html,
      });

      const foreign = await fetch(`${reportOrigin}${reportPath}`, { headers: { cookie: cookieB } });
      expect({ status: foreign.status }).toStrictEqual({ status: 404 });

      const invalid = await fetch(`${reportOrigin}${reportPath}`, {
        headers: { cookie: 'better-auth.session_token=invalid' },
      });
      expect({ status: invalid.status }).toStrictEqual({ status: 404 });

      const pageResponse = await fetch(
        `${reportOrigin}/sign-in?redirect_url=${encodeURIComponent('https://evil.example/steal')}`,
      );
      const page = await pageResponse.text();
      const nonce =
        /'nonce-([^']+)'/u.exec(pageResponse.headers.get('content-security-policy') ?? '')?.[1] ??
        '';
      expect({ status: pageResponse.status }).toStrictEqual({ status: 200 });
      expect(nonce).not.toBe('');
      expect(page).toContain(
        `<script nonce="${nonce}" type="application/json" id="page-data">{"allowedOrigins":["${baseUrl}"]}</script>`,
      );
      expect(page).toContain('redirectTarget(');
      expect(page).toContain("return '/members'");
      expect(page).not.toContain('evil.example');
    } finally {
      await reportServers.publicApi.close();
      await reportServers.privateApi.close();
      await reportServers.telemetry.shutdown();
      store.close();
    }
  },
);

test.skipIf(!dbUrl)(
  'local same-origin reports: sign-in returns to the API /v1 report link over loopback http',
  async () => {
    const { runtime, builtInAuth } = fixture();
    const bucket = 'found230e-report-bucket';
    const evaluation = uuid();
    const execution = uuid();
    const revision = 'b'.repeat(64);
    const html = '<!doctype html><p>interactive report</p>';
    const file = {
      path: 'interactive-report.html',
      bytes: Buffer.byteLength(html),
      sha256: createHash('sha256').update(html).digest('hex'),
    };
    const row = {
      scope: {
        org_id: uuid(),
        evaluation_id: evaluation,
        execution_id: execution,
        request_id: uuid(),
      },
      ref: { key: 'fixture', bytes: 128, sha256: revision },
      prefix: 'fixture/prefix',
    };
    const store = createObjectStore({
      endpoint: 'http://127.0.0.1:9000',
      region: 'fixture',
      accessKeyId: 'fixture',
      secretAccessKey: 'fixture',
    });
    reportMocks.readControllerExecutionResultRow.mockResolvedValue(row);
    vi.spyOn(store, 'readJson').mockResolvedValue(file);
    vi.spyOn(store, 'readVerified').mockImplementation(() =>
      Promise.resolve(Readable.from(Buffer.from(html))),
    );
    const browserReport = reportBrowserAccess({
      baseUrl,
      session: builtInAuth.browserSession(),
      hasOrganization: builtInAuth.hasOrganization,
    });
    expect.assert(browserReport);
    const reportServers = await buildServers({
      ...unusedBuiltIn,
      pool: runtime,
      storage: { store, bucket },
      builtInAuth: {
        handler: builtInAuth.handler,
        signInOrigins: [baseUrl],
      },
      // As main.ts builds it: the auth origin with /v1 links.
      browserReport,
    });
    try {
      const reportOrigin = await reportServers.publicApi.listen({ host: '127.0.0.1', port: 0 });
      const ownerA = await signUpAs(`found230e-local-a-${suffix}@example.test`, 'local-a');
      const organizationA = await createOrganizationFor(
        ownerA.user.id,
        `Found230e Local A ${suffix}`,
        `found230e-local-a-${suffix}`,
      );
      const reportPath = `/v1/orgs/${organizationA.id}/evaluations/${evaluation}/executions/${execution}/reports/${revision}`;
      const reportLink = `${baseUrl}/v1/orgs/${organizationA.id}/evaluations/${evaluation}/executions/${execution}/reports/${revision}`;
      await resetRateLimits();
      const signIn = await pageRequest('/api/auth/sign-in/email', {
        method: 'POST',
        body: { email: ownerA.user.email, password: 'correct horse battery staple' },
      });
      const cookieA = cookieHeader(signIn.cookies);
      // Same-origin reports rely on this: script cannot read the cookie and it has no Domain.
      const sessionCookie = signIn.cookies.find((cookie) => cookie.includes('session_token='));
      const sessionAttributes = (sessionCookie ?? '')
        .split(';')
        .slice(1)
        .map((attribute) => attribute.trim().split('=')[0]?.toLowerCase())
        .filter((name) => name !== 'max-age' && name !== 'expires')
        .sort();
      expect({
        status: signIn.status,
        sessionAttributes,
        lax: /samesite=lax/i.test(sessionCookie ?? ''),
      }).toStrictEqual({
        status: 200,
        sessionAttributes: ['httponly', 'path', 'samesite'],
        lax: true,
      });

      const anonymous = await fetch(`${reportOrigin}${reportPath}`, { redirect: 'manual' });
      const location = new URL(anonymous.headers.get('location') ?? '');
      expect({
        status: anonymous.status,
        origin: location.origin,
        pathname: location.pathname,
        redirect_url: location.searchParams.get('redirect_url'),
      }).toStrictEqual({
        status: 302,
        origin: baseUrl,
        pathname: '/sign-in',
        redirect_url: reportLink,
      });

      const member = await fetch(`${reportOrigin}${reportPath}`, { headers: { cookie: cookieA } });
      expect({
        status: member.status,
        csp: member.headers.get('content-security-policy'),
        body: await member.text(),
      }).toStrictEqual({
        status: 200,
        // Report content never runs as the auth origin: see the README's browser report notes.
        csp: "default-src 'none'; sandbox",
        body: html,
      });
      const reportPage = async (query: string, fetchDest?: string) => {
        const response = await fetch(`${reportOrigin}${reportPath}${query}`, {
          headers: {
            cookie: cookieA,
            accept: 'text/html',
            ...(fetchDest ? { 'sec-fetch-dest': fetchDest } : {}),
          },
        });
        return {
          status: response.status,
          csp: response.headers.get('content-security-policy'),
          body: await response.text(),
        };
      };
      const shell = await reportPage('');
      expect(shell.status).toBe(200);
      expect(shell.csp).toBe(readerHeaders['content-security-policy']);
      expect(shell.body).toContain('src="?view=frame"');
      expect(await reportPage('?view=frame')).toStrictEqual(shell);
      expect(await reportPage('?view=frame', 'document')).toStrictEqual(shell);
      expect(await reportPage('?view=frame', 'iframe')).toStrictEqual({
        status: 200,
        csp: frameContentSecurityPolicy,
        body: html,
      });
      expect(frameContentSecurityPolicy).not.toContain('allow-same-origin');
    } finally {
      await reportServers.publicApi.close();
      await reportServers.privateApi.close();
      await reportServers.telemetry.shutdown();
      store.close();
    }
  },
);

test.skipIf(!dbUrl)(
  '/sign-up/email is refused identically for an existing and an unknown email',
  async () => {
    await resetRateLimits();
    const existing = await signUpAs(`found302-signup-${suffix}@example.test`, 'signup');
    const refusedExisting = await post('sign-up/email', {
      name: 'Probe',
      email: existing.user.email,
      password: 'correct horse battery staple',
    });
    const refusedUnknown = await post('sign-up/email', {
      name: 'Probe',
      email: `found302-unknown-${suffix}@example.test`,
      password: 'correct horse battery staple',
    });
    expect({ status: refusedExisting.status, body: refusedExisting.body }).toStrictEqual({
      status: 400,
      body: {
        message: 'Email and password sign up is not enabled',
        code: 'EMAIL_PASSWORD_SIGN_UP_DISABLED',
      },
    });
    expect({ status: refusedUnknown.status, body: refusedUnknown.body }).toStrictEqual({
      status: 400,
      body: {
        message: 'Email and password sign up is not enabled',
        code: 'EMAIL_PASSWORD_SIGN_UP_DISABLED',
      },
    });
  },
);

test.skipIf(!dbUrl)(
  'a valid pending invitation creates the account, the membership and a working session',
  async () => {
    const { db, builtInAuth } = fixture();
    const owner = await signUpAs(`found302-valid-owner-${suffix}@example.test`, 'valid-owner');
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found302 Valid ${suffix}`,
      `found302-valid-${suffix}`,
    );
    const email = `found302-valid-invitee-${suffix}@example.test`;
    const invitation = await inviteWithOperator(organization.id, email, 'admin');
    const created = await registerFromInvitation(invitation.invitation.id, 'valid-invitee');

    expect(created.user.email).toBe(email);
    const users = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth."user" WHERE email = ${email}`,
    );
    expect(users.rows).toStrictEqual([{ count: 1 }]);
    const members = await db.execute<{ role: string }>(
      sql`SELECT role FROM auth.member WHERE organization_id = ${organization.id} AND user_id = ${created.user.id}`,
    );
    expect(members.rows).toStrictEqual([{ role: 'admin' }]);
    const invitationRow = await db.execute<{ status: string }>(
      sql`SELECT status FROM auth.invitation WHERE id = ${invitation.invitation.id}`,
    );
    expect(invitationRow.rows).toStrictEqual([{ status: 'accepted' }]);
    await expect(
      builtInAuth.resolvePrincipal(new Headers({ authorization: `Bearer ${created.token}` })),
    ).resolves.toStrictEqual({
      actor: { kind: 'user', id: created.user.id },
      org_id: organization.id,
      organization_name: organization.name,
    });

    // The password stored by the endpoint is the one that signs in, so the
    // account works like any other email/password account.
    await resetRateLimits();
    const signedIn = await post('sign-in/email', {
      email,
      password: 'correct horse battery staple',
    });
    expect({
      status: signedIn.status,
      user: signUpResponseSchema.parse(signedIn.body).user,
    }).toStrictEqual({ status: 200, user: { id: created.user.id, email } });
  },
);

test.skipIf(!dbUrl)(
  'expired, cancelled, accepted and unknown invitations are refused without creating a user',
  async () => {
    const { db } = fixture();
    const owner = await signUpAs(`found302-refuse-owner-${suffix}@example.test`, 'refuse-owner');
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found302 Refuse ${suffix}`,
      `found302-refuse-${suffix}`,
    );
    const expiredEmail = `found302-refuse-expired-${suffix}@example.test`;
    const canceledEmail = `found302-refuse-canceled-${suffix}@example.test`;
    const acceptedEmail = `found302-refuse-accepted-${suffix}@example.test`;
    const unknownEmail = `found302-refuse-unknown-${suffix}@example.test`;

    const expired = await inviteWithOperator(organization.id, expiredEmail);
    await db.execute(
      sql`UPDATE auth.invitation SET expires_at = now() - interval '1 minute' WHERE id = ${expired.invitation.id}`,
    );
    const canceled = await inviteWithOperator(organization.id, canceledEmail);
    await db.execute(
      sql`UPDATE auth.invitation SET status = 'canceled' WHERE id = ${canceled.invitation.id}`,
    );
    const accepted = await inviteWithOperator(organization.id, acceptedEmail);
    await db.execute(
      sql`UPDATE auth.invitation SET status = 'accepted' WHERE id = ${accepted.invitation.id}`,
    );

    const cases = [
      { id: expired.invitation.id, email: expiredEmail },
      { id: canceled.invitation.id, email: canceledEmail },
      { id: accepted.invitation.id, email: acceptedEmail },
      { id: uuid(), email: unknownEmail },
    ];
    for (const probe of cases) {
      await resetRateLimits();
      const refused = await pageRequest('/api/auth/invitation/register', {
        method: 'POST',
        body: { invitationId: probe.id, name: 'Probe', password: 'correct horse battery staple' },
      });
      expect({ id: probe.id, status: refused.status, body: refused.body }).toStrictEqual({
        id: probe.id,
        status: 400,
        body: { message: 'Invitation not found', code: 'INVITATION_NOT_FOUND' },
      });
      const users = await db.execute<{ count: number }>(
        sql`SELECT count(*)::int AS count FROM auth."user" WHERE email = ${probe.email}`,
      );
      expect(users.rows).toStrictEqual([{ count: 0 }]);
    }
  },
);

test.skipIf(!dbUrl)(
  'a client-supplied email field is rejected and no account is created',
  async () => {
    await resetRateLimits();
    const owner = await signUpAs(`found302-email-owner-${suffix}@example.test`, 'email-owner');
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found302 Email ${suffix}`,
      `found302-email-${suffix}`,
    );
    const invitedEmail = `found302-email-invitee-${suffix}@example.test`;
    const attacker = `found302-email-attacker-${suffix}@example.test`;
    const invitation = await inviteWithOperator(organization.id, invitedEmail);
    const refused = await pageRequest('/api/auth/invitation/register', {
      method: 'POST',
      body: {
        invitationId: invitation.invitation.id,
        name: 'Probe',
        password: 'correct horse battery staple',
        email: attacker,
      },
    });
    expect({
      status: refused.status,
      code: errorResponseSchema.parse(refused.body).code,
    }).toStrictEqual({ status: 400, code: 'VALIDATION_ERROR' });

    const { db } = fixture();
    const attackerRows = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth."user" WHERE email = ${attacker}`,
    );
    expect(attackerRows.rows).toStrictEqual([{ count: 0 }]);
    const invitedRows = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth."user" WHERE email = ${invitedEmail}`,
    );
    expect(invitedRows.rows).toStrictEqual([{ count: 0 }]);
  },
);

test.skipIf(!dbUrl)('accepting an invitation twice creates exactly one user', async () => {
  const { db } = fixture();
  const owner = await signUpAs(`found302-twice-owner-${suffix}@example.test`, 'twice-owner');
  const organization = await createOrganizationFor(
    owner.user.id,
    `Found302 Twice ${suffix}`,
    `found302-twice-${suffix}`,
  );
  const email = `found302-twice-invitee-${suffix}@example.test`;
  const invitation = await inviteWithOperator(organization.id, email);

  const first = await registerFromInvitation(invitation.invitation.id, 'twice-invitee');
  expect(first.user.email).toBe(email);
  const second = await pageRequest('/api/auth/invitation/register', {
    method: 'POST',
    body: {
      invitationId: invitation.invitation.id,
      name: 'Twice',
      password: 'correct horse battery staple',
    },
  });
  expect({ status: second.status, body: second.body }).toStrictEqual({
    status: 400,
    body: { message: 'Invitation not found', code: 'INVITATION_NOT_FOUND' },
  });

  const users = await db.execute<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM auth."user" WHERE email = ${email}`,
  );
  expect(users.rows).toStrictEqual([{ count: 1 }]);
});

test.skipIf(!dbUrl)(
  'two concurrent accepts of one invitation create exactly one user',
  async () => {
    const { db } = fixture();
    const owner = await signUpAs(
      `found302-concurrent-owner-${suffix}@example.test`,
      'concurrent-owner',
    );
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found302 Concurrent ${suffix}`,
      `found302-concurrent-${suffix}`,
    );
    const email = `found302-concurrent-invitee-${suffix}@example.test`;
    const invitation = await inviteWithOperator(organization.id, email);
    await resetRateLimits();
    const responses = await Promise.all([
      pageRequest('/api/auth/invitation/register', {
        method: 'POST',
        body: {
          invitationId: invitation.invitation.id,
          name: 'C1',
          password: 'correct horse battery staple',
        },
      }),
      pageRequest('/api/auth/invitation/register', {
        method: 'POST',
        body: {
          invitationId: invitation.invitation.id,
          name: 'C2',
          password: 'correct horse battery staple',
        },
      }),
    ]);
    expect(responses.map((response) => response.status).sort()).toStrictEqual([200, 400]);
    const users = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth."user" WHERE email = ${email}`,
    );
    expect(users.rows).toStrictEqual([{ count: 1 }]);
  },
);

test.skipIf(!dbUrl)(
  'two concurrent registrations of different invitations for one email keep one account',
  async () => {
    const { db } = fixture();
    const ownerA = await signUpAs(`found302-race-a-owner-${suffix}@example.test`, 'race-a-owner');
    const ownerB = await signUpAs(`found302-race-b-owner-${suffix}@example.test`, 'race-b-owner');
    const orgA = await createOrganizationFor(
      ownerA.user.id,
      `Found302 Race A ${suffix}`,
      `found302-race-a-${suffix}`,
    );
    const orgB = await createOrganizationFor(
      ownerB.user.id,
      `Found302 Race B ${suffix}`,
      `found302-race-b-${suffix}`,
    );
    const email = `found302-race-invitee-${suffix}@example.test`;
    const invitationA = await inviteWithOperator(orgA.id, email);
    const invitationB = await inviteWithOperator(orgB.id, email);

    await resetRateLimits();
    const [responseA, responseB] = await Promise.all([
      pageRequest('/api/auth/invitation/register', {
        method: 'POST',
        body: {
          invitationId: invitationA.invitation.id,
          name: 'Race A',
          password: 'correct horse battery staple',
        },
      }),
      pageRequest('/api/auth/invitation/register', {
        method: 'POST',
        body: {
          invitationId: invitationB.invitation.id,
          name: 'Race B',
          password: 'correct horse battery staple',
        },
      }),
    ]);

    expect([responseA.status, responseB.status].sort()).toStrictEqual([200, 422]);
    const [winner, loser] =
      responseA.status === 200 ? [responseA, responseB] : [responseB, responseA];
    expect({ code: errorResponseSchema.parse(loser.body).code }).toStrictEqual({
      code: 'ACCOUNT_ALREADY_EXISTS',
    });
    expect(signUpResponseSchema.parse(winner.body).user.email).toBe(email);

    const users = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth."user" WHERE email = ${email}`,
    );
    expect(users.rows).toStrictEqual([{ count: 1 }]);

    // The winning invitation is accepted; the losing one is still pending.
    const winnerInvitationId =
      responseA.status === 200 ? invitationA.invitation.id : invitationB.invitation.id;
    const loserInvitationId =
      responseA.status === 200 ? invitationB.invitation.id : invitationA.invitation.id;
    const winnerRow = await db.execute<{ status: string }>(
      sql`SELECT status FROM auth.invitation WHERE id = ${winnerInvitationId}`,
    );
    expect(winnerRow.rows).toStrictEqual([{ status: 'accepted' }]);
    const loserRow = await db.execute<{ status: string }>(
      sql`SELECT status FROM auth.invitation WHERE id = ${loserInvitationId}`,
    );
    expect(loserRow.rows).toStrictEqual([{ status: 'pending' }]);
  },
);

test.skipIf(!dbUrl)(
  'an invitation for an email with an account is refused and sign-in accepts instead',
  async () => {
    const { db, builtInAuth } = fixture();
    const owner = await signUpAs(
      `found302-existing-owner-${suffix}@example.test`,
      'existing-owner',
    );
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found302 Existing ${suffix}`,
      `found302-existing-${suffix}`,
    );
    const email = `found302-existing-invitee-${suffix}@example.test`;
    const invitee = await signUpAs(email, 'existing-invitee');
    const invitation = await inviteWithOperator(organization.id, email);

    const refused = await pageRequest('/api/auth/invitation/register', {
      method: 'POST',
      body: {
        invitationId: invitation.invitation.id,
        name: 'Existing',
        password: 'correct horse battery staple',
      },
    });
    expect({ status: refused.status, body: refused.body }).toStrictEqual({
      status: 422,
      body: {
        message:
          'An account already exists for this email. Sign in and accept the invitation instead.',
        code: 'ACCOUNT_ALREADY_EXISTS',
      },
    });
    const users = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth."user" WHERE email = ${email}`,
    );
    expect(users.rows).toStrictEqual([{ count: 1 }]);

    const cookie = await signInForPage(email);
    const accepted = await acceptForPage(invitation.invitation.id, cookie);
    expect({ status: accepted.status }).toStrictEqual({ status: 200 });
    const afterUsers = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth."user" WHERE email = ${email}`,
    );
    expect(afterUsers.rows).toStrictEqual([{ count: 1 }]);
    await expect(builtInAuth.resolvePrincipal(new Headers({ cookie }))).resolves.toStrictEqual({
      actor: { kind: 'user', id: invitee.user.id },
      org_id: organization.id,
      organization_name: organization.name,
    });
  },
);
