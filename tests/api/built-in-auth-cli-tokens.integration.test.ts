import { expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { invitationResponseSchema, apiErrorBodySchema } from './built-in-auth.schema.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useBuiltInAuthServer,
  baseUrl,
  suffix,
  origin,
  fixture,
  post,
  signUpAs,
  signUp,
  createOrganizationFor,
  signInForPage,
  cliPairFor,
  approvedCliPair,
  createOrganizationKey,
  meWithKey,
  productOrganizationId,
  cliCredential,
} from './built-in-auth.fixture.ts';

useBuiltInAuthServer();

const listOrganizationKeys = async (organizationId: string) => {
  const { builtInAuth } = fixture();
  return builtInAuth.listOrganizationApiKeys(organizationId);
};

const meWithCliToken = async (token: string, details = false) => {
  const response = await fetch(`${origin}/v1/me`, { headers: cliCredential(token, details) });
  return { status: response.status, body: await response.json() };
};

/**
 * The connection create route is admin-only. This fixture has no connection
 * cipher, so passing the admin gate ends at 503 CONNECTION_UNAVAILABLE.
 */
const createConnectionWithCliToken = async (token: string, organizationId: string) => {
  const response = await fetch(`${origin}/v1/orgs/${organizationId}/connections`, {
    method: 'POST',
    headers: { ...cliCredential(token), 'content-type': 'application/json' },
    body: JSON.stringify({
      id: uuid(),
      name: 'admin-gate-probe',
      auth: { type: 'static', fields: ['api_key'] },
      destinations: ['https://api.example.test'],
      credentials: { api_key: 'unused' },
    }),
  });
  return { status: response.status, body: await response.json() };
};

test.skipIf(!dbUrl)(
  'a CLI access token authenticates whoami with its user, organization and role',
  async () => {
    const { user, organization, pair } = await approvedCliPair('request');
    const productId = await productOrganizationId(organization.id);
    expect.assert(productId);

    expect(await meWithCliToken(pair.access_token)).toStrictEqual({
      status: 200,
      body: {
        actor: { kind: 'user', id: user.user.id },
        organization: {
          id: productId,
          name: `Found231a request ${suffix}`,
          status: 'active',
        },
      },
    });
    expect(await meWithCliToken(pair.access_token, true)).toStrictEqual({
      status: 200,
      body: {
        actor: { kind: 'user', id: user.user.id },
        organization: {
          id: productId,
          name: `Found231a request ${suffix}`,
          status: 'active',
        },
        role: 'org:admin',
        email: user.user.email,
      },
    });
  },
);

test.skipIf(!dbUrl)(
  'an admin-only route accepts owner and admin tokens, refuses a member, and follows a role change',
  async () => {
    const { db } = fixture();
    const owner = await signUp('cli-admin-owner');
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found231a admin ${suffix}`,
      `found231a-admin-${suffix}`,
    );
    const productId = await productOrganizationId(organization.id);
    expect.assert(productId);
    const ownerPair = await cliPairFor(owner.token, organization.id);
    const allowed = await createConnectionWithCliToken(ownerPair.access_token, productId);
    expect({
      status: allowed.status,
      code: apiErrorBodySchema.parse(allowed.body).error.code,
    }).toStrictEqual({ status: 503, code: 'CONNECTION_UNAVAILABLE' });

    const memberEmail = `found231a-admin-member-${suffix}@example.test`;
    const invited = await post(
      'organization/invite-member',
      { organizationId: organization.id, email: memberEmail, role: 'member' },
      { token: owner.token },
    );
    expect({ status: invited.status }).toStrictEqual({ status: 200 });
    const member = await signUpAs(memberEmail, 'admin-member');
    const accepted = await post(
      'organization/accept-invitation',
      { invitationId: invitationResponseSchema.parse(invited.body).id },
      { token: member.token },
    );
    expect({ status: accepted.status }).toStrictEqual({ status: 200 });
    const memberPair = await cliPairFor(member.token, organization.id);

    expect(await meWithCliToken(memberPair.access_token, true)).toMatchObject({
      status: 200,
      body: { role: 'org:member', email: memberEmail },
    });
    const denied = await createConnectionWithCliToken(memberPair.access_token, productId);
    expect({
      status: denied.status,
      ...apiErrorBodySchema.parse(denied.body).error,
    }).toStrictEqual({
      status: 403,
      code: 'ORG_ADMIN_REQUIRED',
      message: 'An organization admin must perform this action.',
    });

    // The role is read on every request, so a promotion applies to the same token.
    await db.execute(
      sql`UPDATE auth.member SET role = 'admin' WHERE user_id = ${member.user.id} AND organization_id = ${organization.id}`,
    );
    expect(await createConnectionWithCliToken(memberPair.access_token, productId)).toMatchObject({
      status: 503,
    });

    // Several roles are stored comma-separated; any admin role grants admin.
    await db.execute(
      sql`UPDATE auth.member SET role = 'admin,member' WHERE user_id = ${member.user.id} AND organization_id = ${organization.id}`,
    );
    expect((await createConnectionWithCliToken(memberPair.access_token, productId)).status).toBe(
      503,
    );

    // A demotion applies to the same token too.
    await db.execute(
      sql`UPDATE auth.member SET role = 'member' WHERE user_id = ${member.user.id} AND organization_id = ${organization.id}`,
    );
    const demoted = await createConnectionWithCliToken(memberPair.access_token, productId);
    expect({
      status: demoted.status,
      code: apiErrorBodySchema.parse(demoted.body).error.code,
    }).toStrictEqual({
      status: 403,
      code: 'ORG_ADMIN_REQUIRED',
    });
  },
);

test.skipIf(!dbUrl)(
  'an unknown, expired or logged-out CLI token answers 401 ORG_CLI_TOKEN_INVALID',
  async () => {
    const { db } = fixture();
    const refused = {
      status: 401,
      code: 'ORG_CLI_TOKEN_INVALID',
      message: 'Run malm login to sign in again.',
    };
    const unknown = await meWithCliToken('mcli_at_unknown');
    expect({
      status: unknown.status,
      ...apiErrorBodySchema.parse(unknown.body).error,
    }).toStrictEqual(refused);

    const expiredPair = await approvedCliPair('request-expired');
    await db.execute(
      sql`UPDATE auth.cli_token SET expires_at = now() - interval '1 second' WHERE user_id = ${expiredPair.user.user.id} AND kind = 'access'`,
    );
    const expired = await meWithCliToken(expiredPair.pair.access_token);
    expect({
      status: expired.status,
      ...apiErrorBodySchema.parse(expired.body).error,
    }).toStrictEqual(refused);

    const revokedPair = await approvedCliPair('request-revoked');
    const loggedOut = await post('cli/logout', { refresh_token: revokedPair.pair.refresh_token });
    expect({ status: loggedOut.status }).toStrictEqual({ status: 200 });
    const revoked = await meWithCliToken(revokedPair.pair.access_token);
    expect({
      status: revoked.status,
      ...apiErrorBodySchema.parse(revoked.body).error,
    }).toStrictEqual(refused);
  },
);

test.skipIf(!dbUrl)(
  'a product organization lost to a failed create hook is relinked for a CLI token',
  async () => {
    const { db } = fixture();
    const { organization, pair } = await approvedCliPair('request-relink');
    const name = `Found231a request-relink ${suffix}`;
    await db.execute(sql`DELETE FROM malm.organizations WHERE id = ${organization.id}::uuid`);

    expect(await meWithCliToken(pair.access_token)).toMatchObject({
      status: 200,
      body: { organization: { id: organization.id, status: 'active', name } },
    });
    const relinked = await db.execute<{ name: string }>(
      sql`SELECT a.name FROM malm.organizations o JOIN auth.organization a ON a.id = o.id WHERE o.id = ${organization.id}::uuid`,
    );
    expect(relinked.rows).toStrictEqual([{ name }]);
  },
);

test.skipIf(!dbUrl)('a removed membership refuses the CLI token in a request', async () => {
  const { db } = fixture();
  const { user, organization, pair } = await approvedCliPair('request-removed');
  // A second organization keeps the refusal organization-specific.
  await createOrganizationFor(
    user.user.id,
    `Found231a request removed two ${suffix}`,
    `found231a-request-removed-two-${suffix}`,
  );
  expect((await meWithCliToken(pair.access_token)).status).toBe(200);

  await db.execute(
    sql`DELETE FROM auth.member WHERE user_id = ${user.user.id} AND organization_id = ${organization.id}`,
  );
  const refused = await meWithCliToken(pair.access_token);
  expect({
    status: refused.status,
    ...apiErrorBodySchema.parse(refused.body).error,
  }).toStrictEqual({
    status: 403,
    code: 'ORG_MEMBERSHIP_REQUIRED',
    message: 'You are not a member of that organization.',
  });
});

test.skipIf(!dbUrl)(
  'an owner creates an organization API key that authenticates the tenant and stops when revoked',
  async () => {
    const { db, builtInAuth } = fixture();
    const owner = await signUp('api-key-owner');
    const name = `Found230d Keys ${suffix}`;
    const organization = await createOrganizationFor(
      owner.user.id,
      name,
      `found230d-keys-${suffix}`,
    );

    const created = await createOrganizationKey(owner.user.id, organization.id);
    // The secret is shown once, carries the routing prefix and lives 90 days.
    expect({
      name: created.name,
      start: created.start,
      secretPrefix: created.key.slice(0, 'malm_'.length),
      lifetimeDays: Math.round((Date.parse(created.expires_at) - Date.now()) / 86_400_000),
    }).toStrictEqual({
      name: 'continuous integration',
      start: created.start,
      secretPrefix: 'malm_',
      lifetimeDays: 90,
    });
    expect(created.start).toMatch(/^malm_[A-Za-z]$/u);

    // Only the hash reaches the database, never the secret.
    const stored = await db.execute<{ key: string }>(
      sql`SELECT key FROM auth.apikey WHERE id = ${created.id}`,
    );
    expect({
      plaintext: stored.rows[0]?.key === created.key,
      length: stored.rows[0]?.key.length,
    }).toStrictEqual({ plaintext: false, length: 43 });

    expect(await meWithKey(created.key)).toStrictEqual({
      status: 200,
      body: {
        actor: { kind: 'api-key', id: created.id },
        organization: {
          id: await productOrganizationId(organization.id),
          name,
          status: 'active',
        },
      },
    });

    // The list shows the key without a secret or hash.
    const listed = await listOrganizationKeys(organization.id);
    const createdAt: unknown = expect.any(String);
    const lastUsedAt: unknown = expect.any(String);
    expect(listed.items).toStrictEqual([
      {
        id: created.id,
        name: 'continuous integration',
        start: created.start,
        created_at: createdAt,
        expires_at: created.expires_at,
        last_used_at: lastUsedAt,
      },
    ]);

    await builtInAuth.revokeOrganizationApiKey(organization.id, created.id);
    const afterRevoke = await meWithKey(created.key);
    expect({
      status: afterRevoke.status,
      ...apiErrorBodySchema.parse(afterRevoke.body).error,
    }).toStrictEqual({
      status: 401,
      code: 'ORG_API_KEY_INVALID',
      message: 'Invalid organization API key.',
    });
    expect((await listOrganizationKeys(organization.id)).items).toStrictEqual([]);
  },
);

test.skipIf(!dbUrl)('the plugin HTTP key routes are disabled and create nothing', async () => {
  const { db } = fixture();
  const owner = await signUp('api-key-shape');
  const organization = await createOrganizationFor(
    owner.user.id,
    `Found230d Shape ${suffix}`,
    `found230d-shape-${suffix}`,
  );
  const authHeaders = { authorization: `Bearer ${owner.token}` };

  const create = await fetch(`${origin}/api/auth/api-key/create`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ organizationId: organization.id }),
  });
  expect(create.status).toBe(404);
  const list = await fetch(
    `${origin}/api/auth/api-key/list?organizationId=${encodeURIComponent(organization.id)}`,
    { headers: authHeaders },
  );
  expect(list.status).toBe(404);
  const get = await fetch(`${origin}/api/auth/api-key/get?keyId=unused`, { headers: authHeaders });
  expect(get.status).toBe(404);
  const del = await fetch(`${origin}/api/auth/api-key/delete`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ keyId: 'unused' }),
  });
  expect(del.status).toBe(404);
  const update = await fetch(`${origin}/api/auth/api-key/update`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ keyId: 'unused', name: 'renamed' }),
  });
  expect(update.status).toBe(404);

  const created = await db.execute<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM auth.apikey WHERE reference_id = ${organization.id}`,
  );
  expect(created.rows).toStrictEqual([{ count: 0 }]);
});

test.skipIf(!dbUrl)('a browser session cannot create an organization API key', async () => {
  const owner = await signUp('api-key-browser');
  const organization = await createOrganizationFor(
    owner.user.id,
    `Found230d Browser ${suffix}`,
    `found230d-browser-${suffix}`,
  );
  const cookie = await signInForPage(owner.user.email);
  const create = await fetch(`${origin}/api/auth/api-key/create`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ organizationId: organization.id, name: 'browser' }),
  });
  expect(create.status).toBe(404);
});

test.skipIf(!dbUrl)(
  'an admin of one organization cannot create a key for another organization',
  async () => {
    const ownerA = await signUp('cross-owner-a');
    const organizationA = await createOrganizationFor(
      ownerA.user.id,
      `Found230d Cross A ${suffix}`,
      `found230d-cross-a-${suffix}`,
    );

    const adminEmail = `found230d-cross-admin-${suffix}@example.test`;
    const invited = await post(
      'organization/invite-member',
      { organizationId: organizationA.id, email: adminEmail, role: 'admin' },
      { token: ownerA.token },
    );
    expect({ status: invited.status }).toStrictEqual({ status: 200 });
    const admin = await signUpAs(adminEmail, 'cross-admin');
    const accepted = await post(
      'organization/accept-invitation',
      { invitationId: invitationResponseSchema.parse(invited.body).id },
      { token: admin.token },
    );
    expect({ status: accepted.status }).toStrictEqual({ status: 200 });

    const ownerB = await signUp('cross-owner-b');
    const organizationB = await createOrganizationFor(
      ownerB.user.id,
      `Found230d Cross B ${suffix}`,
      `found230d-cross-b-${suffix}`,
    );
    const keyB = await createOrganizationKey(ownerB.user.id, organizationB.id);

    // The server-side create re-checks membership and maps the plugin's
    // FORBIDDEN refusal to the route guard's ORG_ADMIN_REQUIRED.
    await expect(createOrganizationKey(admin.user.id, organizationB.id)).rejects.toMatchObject({
      status: 403,
      code: 'ORG_ADMIN_REQUIRED',
    });
    expect({ status: (await meWithKey(keyB.key)).status }).toStrictEqual({ status: 200 });
  },
);

test.skipIf(!dbUrl)('only owners and admins create organization API keys', async () => {
  const { db } = fixture();
  const owner = await signUp('api-key-roles-owner');
  const organization = await createOrganizationFor(
    owner.user.id,
    `Found230d Roles ${suffix}`,
    `found230d-roles-${suffix}`,
  );

  const joined = new Map<string, Awaited<ReturnType<typeof signUp>>>();
  for (const role of ['member', 'admin'] as const) {
    const email = `found230d-key-${role}-${suffix}@example.test`;
    const invited = await post(
      'organization/invite-member',
      { organizationId: organization.id, email, role },
      { token: owner.token },
    );
    expect({ status: invited.status }).toStrictEqual({ status: 200 });
    const user = await signUpAs(email, `key-${role}`);
    const accepted = await post(
      'organization/accept-invitation',
      { invitationId: invitationResponseSchema.parse(invited.body).id },
      { token: user.token },
    );
    expect({ status: accepted.status }).toStrictEqual({ status: 200 });
    joined.set(role, user);
  }
  const member = joined.get('member');
  const admin = joined.get('admin');
  expect.assert(member && admin);

  // A member cannot create: the plugin's FORBIDDEN maps to ORG_ADMIN_REQUIRED.
  await expect(createOrganizationKey(member.user.id, organization.id)).rejects.toMatchObject({
    status: 403,
    code: 'ORG_ADMIN_REQUIRED',
  });
  const created = await db.execute<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM auth.apikey WHERE reference_id = ${organization.id}`,
  );
  expect(created.rows).toStrictEqual([{ count: 0 }]);

  const adminKey = await createOrganizationKey(admin.user.id, organization.id);
  expect(adminKey.name).toBe('continuous integration');
  const ownerKey = await createOrganizationKey(owner.user.id, organization.id);
  expect(ownerKey.start).toMatch(/^malm_[A-Za-z]$/u);
});

test.skipIf(!dbUrl)(
  'an expired or orphaned key is refused, and a key from a suspended organization keeps its refusal',
  async () => {
    const { db } = fixture();
    const owner = await signUp('api-key-refuse');
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found230d Refuse ${suffix}`,
      `found230d-refuse-${suffix}`,
    );
    const expired = await createOrganizationKey(owner.user.id, organization.id);
    await db.execute(
      sql`UPDATE auth.apikey SET expires_at = now() - interval '1 minute' WHERE id = ${expired.id}`,
    );
    const expiredMe = await meWithKey(expired.key);
    expect({
      status: expiredMe.status,
      ...apiErrorBodySchema.parse(expiredMe.body).error,
    }).toStrictEqual({
      status: 401,
      code: 'ORG_API_KEY_INVALID',
      message: 'Invalid organization API key.',
    });

    const suspended = await createOrganizationKey(owner.user.id, organization.id);
    await db.execute(
      sql`UPDATE malm.organizations SET status = 'suspended' WHERE id = ${organization.id}::uuid`,
    );
    const suspendedMe = await meWithKey(suspended.key);
    expect({
      status: suspendedMe.status,
      code: apiErrorBodySchema.parse(suspendedMe.body).error.code,
    }).toStrictEqual({ status: 403, code: 'ORG_SUSPENDED' });
    await db.execute(
      sql`UPDATE malm.organizations SET status = 'active' WHERE id = ${organization.id}::uuid`,
    );
    expect((await meWithKey(suspended.key)).status).toBe(200);

    const orphaned = await createOrganizationKey(owner.user.id, organization.id);
    await db.execute(sql`DELETE FROM auth.organization WHERE id = ${organization.id}`);
    const orphanedMe = await meWithKey(orphaned.key);
    expect({
      status: orphanedMe.status,
      ...apiErrorBodySchema.parse(orphanedMe.body).error,
    }).toStrictEqual({
      status: 401,
      code: 'ORG_API_KEY_INVALID',
      message: 'Invalid organization API key.',
    });
  },
);

test.skipIf(!dbUrl)(
  'the API serves the approval page with a strict policy and a per-response nonce',
  async () => {
    const response = await fetch(`${origin}/device`);
    const html = await response.text();
    const csp = response.headers.get('content-security-policy') ?? '';
    const nonce = /'nonce-([^']+)'/u.exec(csp)?.[1];
    if (!nonce) {
      throw new Error(`No CSP nonce in ${csp}`);
    }
    expect({
      status: response.status,
      contentType: response.headers.get('content-type'),
      cacheControl: response.headers.get('cache-control'),
      frameOptions: response.headers.get('x-frame-options'),
      referrerPolicy: response.headers.get('referrer-policy'),
      contentTypeOptions: response.headers.get('x-content-type-options'),
    }).toStrictEqual({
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
    const second = await fetch(`${origin}/device`);
    await second.text();
    expect(second.headers.get('content-security-policy')).not.toContain(nonce);
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain('<form id="sign-in-form"');
    expect(html).toContain('Ask your organization admin for an invitation');
    expect(html).toContain('this code matches your terminal');
  },
);
