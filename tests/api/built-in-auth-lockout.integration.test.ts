import { expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  apiErrorStatusSchema,
  errorResponseSchema,
  lockedResponseSchema,
} from './built-in-auth.schema.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { createBuiltInAuth, ORG_NOT_SELECTED } from '../../apps/api/src/auth/built-in/index.ts';
import {
  accountLockoutKey,
  lockoutKey,
  pruneStaleLockouts,
} from '../../apps/api/src/auth/built-in/lockout.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useBuiltInAuthServer,
  url,
  baseUrl,
  secret,
  suffix,
  origin,
  fixture,
  roleUrl,
  post,
  cookieHeader,
  resetRateLimits,
  signUp,
  createOrganizationFor,
  setActiveOrganization,
  badSignIn,
  goodSignIn,
} from './built-in-auth.fixture.ts';

useBuiltInAuthServer();

const lockoutRow = async (email: string, clientIp?: string) => {
  const { db } = fixture();
  const result = await db.execute<{ failed_attempts: number; locked_until: Date | null }>(
    clientIp === undefined
      ? sql`SELECT failed_attempts, locked_until FROM auth.account_lockout WHERE starts_with(normalized_email, ${accountLockoutKey(email)}) AND normalized_email <> ${accountLockoutKey(email)}`
      : sql`SELECT failed_attempts, locked_until FROM auth.account_lockout WHERE normalized_email = ${lockoutKey(email, clientIp)}`,
  );
  return result.rows[0];
};

const globalLockoutRow = async (email: string) => {
  const { db } = fixture();
  const result = await db.execute<{ failed_attempts: number; locked_until: Date | null }>(
    sql`SELECT failed_attempts, locked_until FROM auth.account_lockout WHERE normalized_email = ${accountLockoutKey(email)}`,
  );
  return result.rows[0];
};

/** Signs in through the built-in API with a chosen forwarded client address. */
const signInFrom = async (email: string, password: string, clientIp: string) => {
  const { builtInAuth } = fixture();
  await resetRateLimits();
  try {
    await builtInAuth.auth.api.signInEmail({
      body: { email, password },
      headers: new Headers({ origin: baseUrl, 'x-forwarded-for': clientIp }),
    });
    return { status: 200 };
  } catch (error) {
    return { status: apiErrorStatusSchema.parse(error).statusCode };
  }
};

const lockedResponse = (response: { status: number; body: unknown }) => {
  const body = lockedResponseSchema.parse(response.body);
  return { status: response.status, code: body.code, keys: Object.keys(body).sort() };
};

const postTo = async (target: string, path: string, body: unknown) => {
  const response = await fetch(`${target}/api/auth/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

test.skipIf(!dbUrl)(
  'five failures lock an email and the correct password is then refused',
  async () => {
    const user = await signUp('lockout');
    await resetRateLimits();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect({ status: (await badSignIn(user.user.email)).status }).toStrictEqual({ status: 401 });
    }
    const locked = await goodSignIn(user.user.email);
    expect(lockedResponse(locked)).toStrictEqual({
      status: 423,
      code: 'ACCOUNT_LOCKED',
      keys: ['code', 'message'],
    });
    expect(lockedResponseSchema.parse(locked.body).message).toMatch(
      /^Too many failed sign-in attempts\. Try again after .+Z\.$/u,
    );
  },
);

test.skipIf(!dbUrl)(
  'a lock from one client IP does not lock the same email from another IP',
  async () => {
    const user = await signUp('ip-lockout');
    const attackerIp = '198.51.100.10';
    const userIp = '198.51.100.20';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect({
        status: (await signInFrom(user.user.email, 'wrong password', attackerIp)).status,
      }).toStrictEqual({ status: 401 });
    }
    // The attacker's address is locked, so even the correct password is refused there.
    expect({
      status: (await signInFrom(user.user.email, 'correct horse battery staple', attackerIp))
        .status,
    }).toStrictEqual({ status: 423 });
    // Another address still reaches the password check and can sign in.
    expect({
      status: (await signInFrom(user.user.email, 'correct horse battery staple', userIp)).status,
    }).toStrictEqual({ status: 200 });
    expect((await lockoutRow(user.user.email, attackerIp))?.failed_attempts).toBe(5);
    expect(await lockoutRow(user.user.email, userIp)).toBeUndefined();
  },
);

test.skipIf(!dbUrl)('an expired lock lets the correct password through', async () => {
  const { db } = fixture();
  const user = await signUp('lock-window');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    expect({ status: (await badSignIn(user.user.email)).status }).toStrictEqual({ status: 401 });
  }
  await db.execute(
    sql`UPDATE auth.account_lockout SET locked_until = now() - interval '1 minute' WHERE starts_with(normalized_email, ${`${user.user.email}\n`})`,
  );
  expect((await goodSignIn(user.user.email)).status).toBe(200);
  expect(await lockoutRow(user.user.email)).toBeUndefined();
});

test.skipIf(!dbUrl)('unlockAccount clears the lock immediately', async () => {
  const { builtInAuth } = fixture();
  const user = await signUp('unlock');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    expect({ status: (await badSignIn(user.user.email)).status }).toStrictEqual({ status: 401 });
  }
  expect((await lockoutRow(user.user.email))?.failed_attempts).toBe(5);
  await builtInAuth.unlockAccount(user.user.email);
  expect(await lockoutRow(user.user.email)).toBeUndefined();
  expect((await goodSignIn(user.user.email)).status).toBe(200);
});

test.skipIf(!dbUrl)(
  'fifty failures across many client IPs lock the account everywhere',
  async () => {
    const user = await signUp('account-lockout');
    const addresses = Array.from({ length: 10 }, (_, index) => `203.0.113.${String(index + 1)}`);
    for (const clientIp of addresses) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect({
          status: (await signInFrom(user.user.email, 'wrong password', clientIp)).status,
        }).toStrictEqual({ status: 401 });
      }
    }
    expect(await globalLockoutRow(user.user.email)).toMatchObject({ failed_attempts: 50 });
    expect((await globalLockoutRow(user.user.email))?.locked_until).not.toBeNull();
    // A fresh address is locked too, so rotating addresses cannot buy five more guesses.
    expect({
      status: (await signInFrom(user.user.email, 'correct horse battery staple', '203.0.113.99'))
        .status,
    }).toStrictEqual({ status: 423 });
  },
);

test.skipIf(!dbUrl)('unlockAccount clears every address and the account-wide counter', async () => {
  const { builtInAuth } = fixture();
  const user = await signUp('unlock-all');
  for (const clientIp of ['198.51.100.31', '198.51.100.32']) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect({
        status: (await signInFrom(user.user.email, 'wrong password', clientIp)).status,
      }).toStrictEqual({ status: 401 });
    }
  }
  expect((await lockoutRow(user.user.email, '198.51.100.31'))?.failed_attempts).toBe(3);
  expect((await lockoutRow(user.user.email, '198.51.100.32'))?.failed_attempts).toBe(3);
  expect((await globalLockoutRow(user.user.email))?.failed_attempts).toBe(6);
  await builtInAuth.unlockAccount(user.user.email);
  expect(await lockoutRow(user.user.email, '198.51.100.31')).toBeUndefined();
  expect(await lockoutRow(user.user.email, '198.51.100.32')).toBeUndefined();
  expect(await globalLockoutRow(user.user.email)).toBeUndefined();
  expect({
    status: (await signInFrom(user.user.email, 'correct horse battery staple', '198.51.100.33'))
      .status,
  }).toStrictEqual({ status: 200 });
});

test.skipIf(!dbUrl)('unlockAccount leaves a lookalike email alone', async () => {
  const { builtInAuth } = fixture();
  const base = `lookalike-${suffix}@example.test`;
  const lookalike = `${base}.evil`;
  expect({ status: (await badSignIn(base)).status }).toStrictEqual({ status: 401 });
  expect({ status: (await badSignIn(lookalike)).status }).toStrictEqual({ status: 401 });
  await builtInAuth.unlockAccount(base);
  expect(await lockoutRow(base)).toBeUndefined();
  expect(await globalLockoutRow(base)).toBeUndefined();
  expect(await lockoutRow(lookalike)).toMatchObject({ failed_attempts: 1 });
  expect(await globalLockoutRow(lookalike)).toMatchObject({ failed_attempts: 1 });
});

test.skipIf(!dbUrl)('a successful sign-in leaves another address its failure count', async () => {
  const user = await signUp('pair-reset');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    expect({
      status: (await signInFrom(user.user.email, 'wrong password', '198.51.100.41')).status,
    }).toStrictEqual({ status: 401 });
  }
  expect({
    status: (await signInFrom(user.user.email, 'correct horse battery staple', '198.51.100.42'))
      .status,
  }).toStrictEqual({ status: 200 });
  expect((await lockoutRow(user.user.email, '198.51.100.41'))?.failed_attempts).toBe(2);
  expect(await lockoutRow(user.user.email, '198.51.100.42')).toBeUndefined();
});

test.skipIf(!dbUrl)(
  'an email-only row from before per-address keying does not lock sign-in',
  async () => {
    const { db } = fixture();
    const user = await signUp('legacy-row');
    await db.execute(
      sql`INSERT INTO auth.account_lockout (normalized_email, failed_attempts, last_failure_at, locked_until) VALUES (${user.user.email.trim().toLowerCase()}, 5, now(), now() + interval '15 minutes')`,
    );
    expect({
      status: (await signInFrom(user.user.email, 'correct horse battery staple', '198.51.100.51'))
        .status,
    }).toStrictEqual({ status: 200 });
    expect(await lockoutRow(user.user.email, '198.51.100.51')).toBeUndefined();
  },
);

test.skipIf(!dbUrl)('a successful sign-in resets the failure counter', async () => {
  const user = await signUp('reset');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    expect({ status: (await badSignIn(user.user.email)).status }).toStrictEqual({ status: 401 });
  }
  expect((await goodSignIn(user.user.email)).status).toBe(200);
  expect(await lockoutRow(user.user.email)).toBeUndefined();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    expect({ status: (await badSignIn(user.user.email)).status }).toStrictEqual({ status: 401 });
  }
  expect((await lockoutRow(user.user.email))?.locked_until).toBeNull();
  expect((await goodSignIn(user.user.email)).status).toBe(200);
});

test.skipIf(!dbUrl)('an unknown email locks with the same response shape', async () => {
  const known = await signUp('known-lock');
  const unknown = `found230a-unknown-${suffix}@example.test`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    expect({ status: (await badSignIn(known.user.email)).status }).toStrictEqual({ status: 401 });
    expect({ status: (await badSignIn(unknown)).status }).toStrictEqual({ status: 401 });
  }
  const knownLocked = lockedResponse(await goodSignIn(known.user.email));
  const unknownLocked = lockedResponse(await badSignIn(unknown));
  expect(unknownLocked).toStrictEqual(knownLocked);
  expect((await lockoutRow(unknown))?.failed_attempts).toBe(5);
});

test.skipIf(!dbUrl)('concurrent attempts never run more than five password checks', async () => {
  const { builtInAuth } = fixture();
  const email = `found230a-concurrent-${suffix}@example.test`;
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, () =>
      builtInAuth.auth.api.signInEmail({
        body: { email, password: 'wrong password' },
        headers: new Headers({ origin: baseUrl }),
      }),
    ),
  );
  const statuses = results.map((result) =>
    result.status === 'fulfilled' ? 200 : apiErrorStatusSchema.parse(result.reason).statusCode,
  );
  expect(statuses.every((status) => status === 401 || status === 423)).toBe(true);
  // Each 401 is a password check that actually ran; claims are counted before the check.
  expect(statuses.filter((status) => status === 401).length).toBeLessThanOrEqual(5);
  const recorded = await lockoutRow(email);
  expect(recorded?.failed_attempts).toBe(5);
  expect(recorded?.locked_until).not.toBeNull();
  expect(new Date(recorded?.locked_until ?? 0).getTime()).toBeGreaterThan(Date.now());
  expect({ status: (await badSignIn(email)).status }).toStrictEqual({ status: 423 });
});

test.skipIf(!dbUrl)('stale lockout rows are pruned and live ones are kept', async () => {
  const { db } = fixture();
  const stale = `found230b-stale-${suffix}@example.test`;
  const live = `found230b-live-${suffix}@example.test`;
  expect({ status: (await badSignIn(stale)).status }).toStrictEqual({ status: 401 });
  expect({ status: (await badSignIn(live)).status }).toStrictEqual({ status: 401 });
  await db.execute(
    sql`UPDATE auth.account_lockout SET last_failure_at = now() - interval '16 minutes' WHERE starts_with(normalized_email, ${`${stale}\n`})`,
  );
  await pruneStaleLockouts(db);
  expect(await lockoutRow(stale)).toBeUndefined();
  expect((await lockoutRow(live))?.failed_attempts).toBe(1);
});

test.skipIf(!dbUrl)('a foreign origin is refused and the trusted origin is accepted', async () => {
  const user = await signUp('csrf');
  await resetRateLimits();
  const foreign = await post(
    'sign-in/email',
    { email: user.user.email, password: 'wrong password' },
    { origin: 'https://evil.example' },
  );
  expect({ status: foreign.status, body: foreign.body }).toStrictEqual({
    status: 403,
    body: { message: 'Invalid origin', code: 'INVALID_ORIGIN' },
  });
  await resetRateLimits();
  const trusted = await post('sign-in/email', {
    email: user.user.email,
    password: 'wrong password',
  });
  expect(trusted.status).toBe(401);
});

test.skipIf(!dbUrl)('an expired session is refused with a cookie and a bearer token', async () => {
  const { db } = fixture();
  const user = await signUp('expiry');
  await resetRateLimits();
  const signIn = await post('sign-in/email', {
    email: user.user.email,
    password: 'correct horse battery staple',
  });
  expect({ status: signIn.status }).toStrictEqual({ status: 200 });
  const cookie = cookieHeader(signIn.cookies);
  await db.execute(
    sql`UPDATE auth.session SET expires_at = now() - interval '1 minute' WHERE user_id = ${user.user.id}`,
  );
  const viaCookie = await fetch(`${origin}/api/auth/get-session`, {
    headers: { cookie },
  });
  expect({ status: viaCookie.status, body: await viaCookie.json() }).toStrictEqual({
    status: 200,
    body: null,
  });
  const viaBearer = await fetch(`${origin}/api/auth/get-session`, {
    headers: { authorization: `Bearer ${user.token}` },
  });
  expect({ status: viaBearer.status, body: await viaBearer.json() }).toStrictEqual({
    status: 200,
    body: null,
  });
});

test.skipIf(!dbUrl)('two instances share one database rate-limit counter', async () => {
  if (!url) {
    return;
  }
  const { runtime } = fixture();
  const user = await signUp('rate-limit');
  const secondAuth = await createBuiltInAuth({
    databaseUrl: roleUrl(url, 'malm_auth'),
    secret,
    baseUrl,
  });
  const secondServers = await buildServers({
    ...unusedBuiltIn,
    pool: runtime,
    builtInAuth: { handler: secondAuth.handler },
  });
  try {
    const secondOrigin = await secondServers.publicApi.listen({ host: '127.0.0.1', port: 0 });
    await resetRateLimits();
    const credentials = { email: user.user.email, password: 'correct horse battery staple' };
    const statuses = [];
    for (let attempt = 0; attempt < 15; attempt += 1) {
      statuses.push((await post('sign-in/email', credentials)).status);
      statuses.push((await postTo(secondOrigin, 'sign-in/email', credentials)).status);
    }
    expect(statuses).toStrictEqual(Array.from({ length: 30 }, () => 200));
    const limited = await postTo(secondOrigin, 'sign-in/email', {
      email: user.user.email,
      password: 'correct horse battery staple',
    });
    expect({ status: limited.status, body: limited.body }).toStrictEqual({
      status: 429,
      body: { message: 'Too many requests. Please try again later.' },
    });
  } finally {
    await secondServers.publicApi.close();
    await secondServers.privateApi.close();
    await secondServers.telemetry.shutdown();
    await secondAuth.close();
  }
});

/** Sends one email sign-in through the auth handler from a chosen client address. */
const signInAt = async (clientIp: string, email: string, password: string) => {
  const { builtInAuth } = fixture();
  const response = await builtInAuth.handler(
    new Request(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, 'x-forwarded-for': clientIp },
      body: JSON.stringify({ email, password }),
    }),
  );
  return { status: response.status, body: await response.json() };
};

test.skipIf(!dbUrl)(
  'one address gets 30 email sign-ins per minute and another address keeps its own budget',
  async () => {
    const user = await signUp('rate-budget');
    const sharedIp = '198.51.100.30';
    await resetRateLimits();
    const statuses = [];
    for (let attempt = 0; attempt < 30; attempt += 1) {
      statuses.push(
        (await signInAt(sharedIp, user.user.email, 'correct horse battery staple')).status,
      );
    }
    expect(statuses).toStrictEqual(Array.from({ length: 30 }, () => 200));
    expect(await signInAt(sharedIp, user.user.email, 'correct horse battery staple')).toStrictEqual(
      { status: 429, body: { message: 'Too many requests. Please try again later.' } },
    );
    expect(
      (await signInAt('198.51.100.31', user.user.email, 'correct horse battery staple')).status,
    ).toBe(200);
  },
);

test.skipIf(!dbUrl)(
  'five failures from one address lock the email before the rate limit applies',
  async () => {
    const user = await signUp('rate-lockout');
    const clientIp = '198.51.100.40';
    await resetRateLimits();
    const statuses = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      statuses.push((await signInAt(clientIp, user.user.email, 'wrong password')).status);
    }
    expect(statuses).toStrictEqual([401, 401, 401, 401, 401]);
    const locked = await signInAt(clientIp, user.user.email, 'correct horse battery staple');
    expect(lockedResponse(locked)).toStrictEqual({
      status: 423,
      code: 'ACCOUNT_LOCKED',
      keys: ['code', 'message'],
    });
  },
);

test.skipIf(!dbUrl)(
  'a signed-up user cannot create an organization and a same-domain user without an invitation gets ORG_NOT_SELECTED',
  async () => {
    const { builtInAuth } = fixture();
    const user = await signUp('no-org');
    const attempt = await post(
      'organization/create',
      { name: `Found230c Public ${suffix}`, slug: `found230c-public-${suffix}` },
      { token: user.token },
    );
    expect({
      status: attempt.status,
      code: errorResponseSchema.parse(attempt.body).code,
    }).toStrictEqual({
      status: 403,
      code: 'YOU_ARE_NOT_ALLOWED_TO_CREATE_A_NEW_ORGANIZATION',
    });

    // An invitation to a different example.test address exists, so this answer
    // would change if anything matched on the email domain.
    const inviter = await signUp('domain-inviter');
    const organization = await createOrganizationFor(
      inviter.user.id,
      `Found230c Domain ${suffix}`,
      `found230c-domain-${suffix}`,
    );
    await setActiveOrganization(inviter.token, organization.id);
    const invited = await post(
      'organization/invite-member',
      {
        organizationId: organization.id,
        email: `found230c-domain-invitee-${suffix}@example.test`,
        role: 'member',
      },
      { token: inviter.token },
    );
    expect({ status: invited.status }).toStrictEqual({ status: 200 });

    await expect(
      builtInAuth.resolvePrincipal(new Headers({ authorization: `Bearer ${user.token}` })),
    ).rejects.toMatchObject({
      status: 403,
      code: ORG_NOT_SELECTED,
      message: 'You are not a member of any organization. Ask an admin for an invitation.',
    });
  },
);
