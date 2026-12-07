import { expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { apiKeyCreatedSchema, apiKeyListSchema } from '@malm/contracts';
import { invitationResponseSchema, apiErrorBodySchema } from './built-in-auth.schema.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useBuiltInAuthServer,
  suffix,
  origin,
  fixture,
  post,
  signUpAs,
  signUp,
  createOrganizationFor,
  setActiveOrganization,
  cliPairFor,
  createOrganizationKey,
  meWithKey,
  productOrganizationId,
  cliCredential,
} from './built-in-auth.fixture.ts';

useBuiltInAuthServer();

const apiKeysUrl = (productId: string, suffix = '') =>
  `${origin}/v1/orgs/${productId}/api-keys${suffix}`;

/** A product API-key route call with a built-in CLI token. */
const apiKeysRequest = async (
  token: string,
  productId: string,
  options: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown; suffix?: string } = {},
) => {
  const response = await fetch(apiKeysUrl(productId, options.suffix ?? ''), {
    method: options.method ?? 'GET',
    headers: {
      ...cliCredential(token),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return {
    status: response.status,
    body: response.status === 204 ? null : await response.json(),
  };
};

/** A raw `malm_` key used as the request credential, like an integration would. */
const apiKeysRequestWithKey = async (
  key: string,
  productId: string,
  options: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown; suffix?: string } = {},
) => {
  const response = await fetch(apiKeysUrl(productId, options.suffix ?? ''), {
    method: options.method ?? 'GET',
    headers: {
      authorization: `Bearer ${key}`,
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return {
    status: response.status,
    body: response.status === 204 ? null : await response.json(),
  };
};

test.skipIf(!dbUrl)(
  'an admin creates, lists and revokes an organization API key through the product route',
  async () => {
    const { db } = fixture();
    const owner = await signUp('api-key-product-owner');
    const name = `Found230f Product ${suffix}`;
    const organization = await createOrganizationFor(
      owner.user.id,
      name,
      `found230f-product-${suffix}`,
    );
    await setActiveOrganization(owner.token, organization.id);
    const pair = await cliPairFor(owner.token, organization.id);
    const productId = await productOrganizationId(organization.id);
    expect.assert(productId);

    const created = await apiKeysRequest(pair.access_token, productId, {
      method: 'POST',
      body: { name: 'continuous integration' },
    });
    expect({ status: created.status }).toStrictEqual({ status: 201 });
    const key = apiKeyCreatedSchema.parse(created.body);
    expect({
      secretPrefix: key.key.slice(0, 'malm_'.length),
      name: key.name,
      lifetimeDays: Math.round((Date.parse(key.expires_at) - Date.now()) / 86_400_000),
    }).toStrictEqual({
      secretPrefix: 'malm_',
      name: 'continuous integration',
      lifetimeDays: 90,
    });
    expect(key.start).toMatch(/^malm_[A-Za-z]$/u);

    // Only the hash reaches the database, never the secret.
    const stored = await db.execute<{ key: string }>(
      sql`SELECT key FROM auth.apikey WHERE id = ${key.id}`,
    );
    expect({
      plaintext: stored.rows[0]?.key === key.key,
      length: stored.rows[0]?.key.length,
    }).toStrictEqual({ plaintext: false, length: 43 });

    // The key authenticates a product request.
    expect(await meWithKey(key.key)).toMatchObject({
      status: 200,
      body: {
        actor: { kind: 'api-key', id: key.id },
        organization: { id: await productOrganizationId(organization.id), name },
      },
    });

    // The list shows it without a secret or hash. Usage is recorded off the request path.
    let listed = await apiKeysRequest(pair.access_token, productId);
    await expect
      .poll(async () => {
        listed = await apiKeysRequest(pair.access_token, productId);
        return apiKeyListSchema.parse(listed.body).items[0]?.last_used_at;
      })
      .toBeTruthy();
    expect({ status: listed.status }).toStrictEqual({ status: 200 });
    const createdAt: unknown = expect.any(String);
    const expiresAt: unknown = expect.any(String);
    const lastUsedAt: unknown = expect.any(String);
    expect(apiKeyListSchema.parse(listed.body).items).toStrictEqual([
      {
        id: key.id,
        name: 'continuous integration',
        start: key.start,
        created_at: createdAt,
        expires_at: expiresAt,
        last_used_at: lastUsedAt,
      },
    ]);
    expect(JSON.stringify(listed.body)).not.toContain(key.key);
    expect(JSON.stringify(listed.body)).not.toContain('"key"');

    // Revoke returns 204 and the next request with the key is refused.
    const revoked = await apiKeysRequest(pair.access_token, productId, {
      method: 'DELETE',
      suffix: `/${key.id}`,
    });
    expect({ status: revoked.status, body: revoked.body }).toStrictEqual({
      status: 204,
      body: null,
    });
    expect(await meWithKey(key.key)).toMatchObject({
      status: 401,
      body: { error: { code: 'ORG_API_KEY_INVALID', message: 'Invalid organization API key.' } },
    });
  },
);

test.skipIf(!dbUrl)('a member cannot manage organization API keys', async () => {
  const owner = await signUp('api-key-product-member-owner');
  const organization = await createOrganizationFor(
    owner.user.id,
    `Found230f Member ${suffix}`,
    `found230f-member-${suffix}`,
  );
  await setActiveOrganization(owner.token, organization.id);
  const memberEmail = `found230f-member-user-${suffix}@example.test`;
  const invited = await post(
    'organization/invite-member',
    { organizationId: organization.id, email: memberEmail, role: 'member' },
    { token: owner.token },
  );
  expect({ status: invited.status }).toStrictEqual({ status: 200 });
  const member = await signUpAs(memberEmail, 'member-user');
  const accepted = await post(
    'organization/accept-invitation',
    { invitationId: invitationResponseSchema.parse(invited.body).id },
    { token: member.token },
  );
  expect({ status: accepted.status }).toStrictEqual({ status: 200 });
  const memberPair = await cliPairFor(member.token, organization.id);
  const productId = await productOrganizationId(organization.id);
  expect.assert(productId);

  const attempt = await apiKeysRequest(memberPair.access_token, productId, {
    method: 'POST',
    body: { name: 'nope' },
  });
  expect({
    status: attempt.status,
    ...apiErrorBodySchema.parse(attempt.body).error,
  }).toStrictEqual({
    status: 403,
    code: 'ORG_ADMIN_REQUIRED',
    message: 'An organization admin must perform this action.',
  });
});

test.skipIf(!dbUrl)('an organization API key cannot manage API keys', async () => {
  const owner = await signUp('api-key-product-nonadmin');
  const organization = await createOrganizationFor(
    owner.user.id,
    `Found230f Nonadmin ${suffix}`,
    `found230f-nonadmin-${suffix}`,
  );
  await setActiveOrganization(owner.token, organization.id);
  const pair = await cliPairFor(owner.token, organization.id);
  const productId = await productOrganizationId(organization.id);
  expect.assert(productId);

  const created = await apiKeysRequest(pair.access_token, productId, {
    method: 'POST',
    body: { name: 'ci' },
  });
  const key = apiKeyCreatedSchema.parse(created.body);

  // The key itself must not mint more keys.
  const mint = await apiKeysRequestWithKey(key.key, productId, {
    method: 'POST',
    body: { name: 'sneaky' },
  });
  expect({
    status: mint.status,
    ...apiErrorBodySchema.parse(mint.body).error,
  }).toStrictEqual({
    status: 403,
    code: 'ORG_ADMIN_REQUIRED',
    message: 'Only a signed-in organization admin can manage API keys.',
  });
});

test.skipIf(!dbUrl)(
  'an admin of one organization cannot list or revoke another organization key',
  async () => {
    const ownerA = await signUp('api-key-product-cross-a');
    const organizationA = await createOrganizationFor(
      ownerA.user.id,
      `Found230f CrossA ${suffix}`,
      `found230f-crossa-${suffix}`,
    );
    await setActiveOrganization(ownerA.token, organizationA.id);
    const pairA = await cliPairFor(ownerA.token, organizationA.id);
    const productA = await productOrganizationId(organizationA.id);
    expect.assert(productA);

    const ownerB = await signUp('api-key-product-cross-b');
    const organizationB = await createOrganizationFor(
      ownerB.user.id,
      `Found230f CrossB ${suffix}`,
      `found230f-crossb-${suffix}`,
    );
    await setActiveOrganization(ownerB.token, organizationB.id);
    const pairB = await cliPairFor(ownerB.token, organizationB.id);
    const productB = await productOrganizationId(organizationB.id);
    expect.assert(productB);

    const createdB = await apiKeysRequest(pairB.access_token, productB, {
      method: 'POST',
      body: { name: 'b-key' },
    });
    const keyB = apiKeyCreatedSchema.parse(createdB.body);

    // Org A's admin lists only its own (empty) keys.
    const listA = await apiKeysRequest(pairA.access_token, productA);
    expect({
      status: listA.status,
      items: apiKeyListSchema.parse(listA.body).items,
    }).toStrictEqual({ status: 200, items: [] });

    // Org A's admin cannot revoke org B's key id: 404, and the key still works.
    const revokeA = await apiKeysRequest(pairA.access_token, productA, {
      method: 'DELETE',
      suffix: `/${keyB.id}`,
    });
    expect({
      status: revokeA.status,
      ...apiErrorBodySchema.parse(revokeA.body).error,
    }).toStrictEqual({
      status: 404,
      code: 'NOT_FOUND',
      message: 'Resource not found.',
    });
    expect((await meWithKey(keyB.key)).status).toBe(200);
  },
);

test.skipIf(!dbUrl)(
  'an organization API key cannot list or revoke organization API keys',
  async () => {
    const owner = await signUp('api-key-product-nonadmin-list');
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found230f Nonadmin List ${suffix}`,
      `found230f-nonadmin-list-${suffix}`,
    );
    await setActiveOrganization(owner.token, organization.id);
    const pair = await cliPairFor(owner.token, organization.id);
    const productId = await productOrganizationId(organization.id);
    expect.assert(productId);

    const created = await apiKeysRequest(pair.access_token, productId, {
      method: 'POST',
      body: { name: 'ci' },
    });
    const key = apiKeyCreatedSchema.parse(created.body);

    // A leaked key must not read the list or revoke anything.
    const list = await apiKeysRequestWithKey(key.key, productId);
    expect({
      status: list.status,
      ...apiErrorBodySchema.parse(list.body).error,
    }).toStrictEqual({
      status: 403,
      code: 'ORG_ADMIN_REQUIRED',
      message: 'Only a signed-in organization admin can manage API keys.',
    });
    const revoke = await apiKeysRequestWithKey(key.key, productId, {
      method: 'DELETE',
      suffix: `/${key.id}`,
    });
    expect({
      status: revoke.status,
      ...apiErrorBodySchema.parse(revoke.body).error,
    }).toStrictEqual({
      status: 403,
      code: 'ORG_ADMIN_REQUIRED',
      message: 'Only a signed-in organization admin can manage API keys.',
    });
    expect((await meWithKey(key.key)).status).toBe(200);
  },
);

test.skipIf(!dbUrl)('a member cannot list or revoke organization API keys', async () => {
  const owner = await signUp('api-key-product-member-list');
  const organization = await createOrganizationFor(
    owner.user.id,
    `Found230f Member List ${suffix}`,
    `found230f-member-list-${suffix}`,
  );
  await setActiveOrganization(owner.token, organization.id);
  const memberEmail = `found230f-member-list-user-${suffix}@example.test`;
  const invited = await post(
    'organization/invite-member',
    { organizationId: organization.id, email: memberEmail, role: 'member' },
    { token: owner.token },
  );
  expect({ status: invited.status }).toStrictEqual({ status: 200 });
  const member = await signUpAs(memberEmail, 'member-list-user');
  const accepted = await post(
    'organization/accept-invitation',
    { invitationId: invitationResponseSchema.parse(invited.body).id },
    { token: member.token },
  );
  expect({ status: accepted.status }).toStrictEqual({ status: 200 });
  const memberPair = await cliPairFor(member.token, organization.id);
  const productId = await productOrganizationId(organization.id);
  expect.assert(productId);

  const list = await apiKeysRequest(memberPair.access_token, productId);
  expect({
    status: list.status,
    ...apiErrorBodySchema.parse(list.body).error,
  }).toStrictEqual({
    status: 403,
    code: 'ORG_ADMIN_REQUIRED',
    message: 'An organization admin must perform this action.',
  });
  const revoke = await apiKeysRequest(memberPair.access_token, productId, {
    method: 'DELETE',
    suffix: `/missing-${suffix}`,
  });
  expect({
    status: revoke.status,
    ...apiErrorBodySchema.parse(revoke.body).error,
  }).toStrictEqual({
    status: 403,
    code: 'ORG_ADMIN_REQUIRED',
    message: 'An organization admin must perform this action.',
  });
});

test.skipIf(!dbUrl)(
  'an admin using another organization URL cannot list or revoke its keys',
  async () => {
    const ownerA = await signUp('api-key-product-url-a');
    const organizationA = await createOrganizationFor(
      ownerA.user.id,
      `Found230f UrlA ${suffix}`,
      `found230f-urla-${suffix}`,
    );
    await setActiveOrganization(ownerA.token, organizationA.id);
    const pairA = await cliPairFor(ownerA.token, organizationA.id);
    const productA = await productOrganizationId(organizationA.id);
    expect.assert(productA);

    const ownerB = await signUp('api-key-product-url-b');
    const organizationB = await createOrganizationFor(
      ownerB.user.id,
      `Found230f UrlB ${suffix}`,
      `found230f-urlb-${suffix}`,
    );
    await setActiveOrganization(ownerB.token, organizationB.id);
    const pairB = await cliPairFor(ownerB.token, organizationB.id);
    const productB = await productOrganizationId(organizationB.id);
    expect.assert(productB);
    const createdB = await apiKeysRequest(pairB.access_token, productB, {
      method: 'POST',
      body: { name: 'b-key' },
    });
    const keyB = apiKeyCreatedSchema.parse(createdB.body);

    // Org A's admin token against org B's URL is refused before any read.
    const list = await apiKeysRequest(pairA.access_token, productB);
    expect({
      status: list.status,
      ...apiErrorBodySchema.parse(list.body).error,
    }).toStrictEqual({ status: 404, code: 'NOT_FOUND', message: 'Resource not found.' });
    const revoke = await apiKeysRequest(pairA.access_token, productB, {
      method: 'DELETE',
      suffix: `/${keyB.id}`,
    });
    expect({
      status: revoke.status,
      ...apiErrorBodySchema.parse(revoke.body).error,
    }).toStrictEqual({ status: 404, code: 'NOT_FOUND', message: 'Resource not found.' });
    expect((await meWithKey(keyB.key)).status).toBe(200);
  },
);

test.skipIf(!dbUrl)(
  'an admin demoted to member is refused list and revoke on the next request',
  async () => {
    const { db } = fixture();
    const owner = await signUp('api-key-product-demote');
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found230f Demote ${suffix}`,
      `found230f-demote-${suffix}`,
    );
    await setActiveOrganization(owner.token, organization.id);
    const adminEmail = `found230f-demote-admin-${suffix}@example.test`;
    const invited = await post(
      'organization/invite-member',
      { organizationId: organization.id, email: adminEmail, role: 'admin' },
      { token: owner.token },
    );
    expect({ status: invited.status }).toStrictEqual({ status: 200 });
    const admin = await signUpAs(adminEmail, 'demote-admin');
    const accepted = await post(
      'organization/accept-invitation',
      { invitationId: invitationResponseSchema.parse(invited.body).id },
      { token: admin.token },
    );
    expect({ status: accepted.status }).toStrictEqual({ status: 200 });
    const adminPair = await cliPairFor(admin.token, organization.id);
    const productId = await productOrganizationId(organization.id);
    expect.assert(productId);

    const created = await apiKeysRequest(adminPair.access_token, productId, {
      method: 'POST',
      body: { name: 'ci' },
    });
    const key = apiKeyCreatedSchema.parse(created.body);

    // The role is read on every request, so a demotion applies to the same token.
    await db.execute(
      sql`UPDATE auth.member SET role = 'member' WHERE user_id = ${admin.user.id} AND organization_id = ${organization.id}`,
    );
    const list = await apiKeysRequest(adminPair.access_token, productId);
    expect({
      status: list.status,
      ...apiErrorBodySchema.parse(list.body).error,
    }).toStrictEqual({
      status: 403,
      code: 'ORG_ADMIN_REQUIRED',
      message: 'An organization admin must perform this action.',
    });
    const revoke = await apiKeysRequest(adminPair.access_token, productId, {
      method: 'DELETE',
      suffix: `/${key.id}`,
    });
    expect({
      status: revoke.status,
      ...apiErrorBodySchema.parse(revoke.body).error,
    }).toStrictEqual({
      status: 403,
      code: 'ORG_ADMIN_REQUIRED',
      message: 'An organization admin must perform this action.',
    });
  },
);

test.skipIf(!dbUrl)('a legacy key with no name still lists without failing', async () => {
  const { db, builtInAuth } = fixture();
  const owner = await signUp('api-key-null-name');
  const organization = await createOrganizationFor(
    owner.user.id,
    `Found230d Null Name ${suffix}`,
    `found230d-null-name-${suffix}`,
  );
  const created = await createOrganizationKey(owner.user.id, organization.id);
  await db.execute(sql`UPDATE auth.apikey SET name = NULL WHERE id = ${created.id}`);

  const listed = await builtInAuth.listOrganizationApiKeys(organization.id);
  const createdAt: unknown = expect.any(String);
  expect(listed.items).toStrictEqual([
    {
      id: created.id,
      name: '(unnamed)',
      start: created.start,
      created_at: createdAt,
      expires_at: created.expires_at,
      last_used_at: null,
    },
  ]);
});

test.skipIf(!dbUrl)(
  'concurrent requests with one organization API key all succeed even while its row is locked',
  async () => {
    const { db } = fixture();
    const owner = await signUp('api-key-concurrent-owner');
    const organization = await createOrganizationFor(
      owner.user.id,
      `Found406 Concurrent ${suffix}`,
      `found406-concurrent-${suffix}`,
    );
    const key = await createOrganizationKey(owner.user.id, organization.id);

    // A writer holding the key row (the API's 5 s statement timeout would cancel any
    // per-request write to it) must not turn authentication into a 401.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM auth.apikey WHERE id = ${key.id} FOR UPDATE`);
      locked();
      await held;
    });
    await isLocked;
    try {
      const results = await Promise.all(Array.from({ length: 20 }, () => meWithKey(key.key)));
      expect(results.map((result) => result.status)).toStrictEqual(Array(20).fill(200));
    } finally {
      release();
      await holder;
    }
  },
);

test.skipIf(!dbUrl)('an unknown or expired organization API key is refused with 401', async () => {
  const { db } = fixture();
  const owner = await signUp('api-key-invalid-owner');
  const organization = await createOrganizationFor(
    owner.user.id,
    `Found406 Invalid ${suffix}`,
    `found406-invalid-${suffix}`,
  );
  const key = await createOrganizationKey(owner.user.id, organization.id);
  const unknown = await meWithKey(`malm_${'x'.repeat(40)}`);
  expect(apiErrorBodySchema.parse(unknown.body).error.code).toBe('ORG_API_KEY_INVALID');
  await db.execute(
    sql`UPDATE auth.apikey SET expires_at = now() - interval '1 second' WHERE id = ${key.id}`,
  );
  const expired = await meWithKey(key.key);
  expect({
    statuses: [unknown.status, expired.status],
    code: apiErrorBodySchema.parse(expired.body).error.code,
  }).toStrictEqual({ statuses: [401, 401], code: 'ORG_API_KEY_INVALID' });
});
