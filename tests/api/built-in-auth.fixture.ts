import { afterAll, beforeAll, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import type { z } from 'zod';
import {
  adminErrorSchema,
  adminInviteOutputSchema,
  cliTokenPairSchema,
  deviceCodeResponseSchema,
  organizationResponseSchema,
  signUpResponseSchema,
} from './built-in-auth.schema.ts';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { createBuiltInAuth } from '../../apps/api/src/auth/built-in/index.ts';
import { runAuthAdmin } from '../../apps/api/src/auth/built-in/admin.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

export let url = '';

let suiteDatabase: SuiteDatabase | undefined;

export const baseUrl = 'http://127.0.0.1:3100';

export const secret = 'built-in-auth-integration-secret-32-chars';

export const password = 'integration-test';

export const usage = 'Usage: auth:admin <create-admin|invite|reset-link|unlock> [--flag value ...]';

export const suffix = uuid().slice(0, 8);

export let db: ReturnType<typeof openDatabase> | undefined;

export let runtime: ReturnType<typeof openDatabase> | undefined;

export let builtInAuth: Awaited<ReturnType<typeof createBuiltInAuth>> | undefined;

let servers: Awaited<ReturnType<typeof buildServers>> | undefined;

export let origin: string;

export let outbound: string[];

const originalFetch = globalThis.fetch;

export const fixture = (): {
  db: NonNullable<typeof db>;
  runtime: NonNullable<typeof runtime>;
  builtInAuth: NonNullable<typeof builtInAuth>;
  servers: NonNullable<typeof servers>;
} => {
  if (!db || !runtime || !builtInAuth || !servers) {
    throw new Error('Built-in auth fixture did not start.');
  }
  return { db, runtime, builtInAuth, servers };
};

export const roleUrl = (databaseUrl: string, role: string) => {
  const value = new URL(databaseUrl);
  value.username = role;
  value.password = password;
  return value.href;
};

type PostOptions = { token?: string; origin?: string };

export const post = async (path: string, body: unknown, options: PostOptions = {}) => {
  const response = await fetch(`${origin}/api/auth/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: options.origin ?? baseUrl,
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: await response.json(),
    cookies: response.headers.getSetCookie(),
  };
};

export const cookieHeader = (cookies: string[]) =>
  cookies.map((cookie) => cookie.split(';')[0]).join('; ');

/** The sign-in limiter allows 3 requests per 10 s; tests clear it instead of sleeping. */
export const resetRateLimits = async () => {
  const { db } = fixture();
  await db.execute(sql`DELETE FROM auth.rate_limit`);
};

export const signUpAs = async (email: string, label: string) => {
  const { builtInAuth } = fixture();
  const context = await builtInAuth.auth.$context;
  const user = await context.internalAdapter.createUser(
    { email: email.toLowerCase(), name: `User ${label}`, emailVerified: false },
    { method: 'admin' },
  );
  const hash = await context.password.hash('correct horse battery staple');
  await context.internalAdapter.linkAccount({
    userId: user.id,
    providerId: 'credential',
    accountId: user.id,
    password: hash,
  });
  const session = await context.internalAdapter.createSession(user.id);
  return {
    token: session.token,
    user: { id: user.id, email: user.email },
    cookie: '',
  };
};

export const signUp = async (label: string) =>
  signUpAs(`found230a-${label}-${suffix}@example.test`, label);

/** Public creation is off, so tests provision organizations the operator way. */
export const createOrganizationFor = async (userId: string, name: string, slug: string) => {
  const { builtInAuth } = fixture();
  const created = await builtInAuth.auth.api.createOrganization({
    body: { name, slug, userId },
  });
  return organizationResponseSchema.parse(created);
};

export const adminEnv = (databaseUrl = roleUrl(url, 'malm_auth')) => ({
  AUTH_DATABASE_URL: databaseUrl,
  BETTER_AUTH_SECRET: secret,
  BETTER_AUTH_URL: baseUrl,
});

export const adminOutput = <T>(
  schema: z.ZodType<T>,
  result: Awaited<ReturnType<typeof runAuthAdmin>>,
): T => {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.message}`);
  }
  return schema.parse(result.output);
};

export const expectAdminError = (
  result: Awaited<ReturnType<typeof runAuthAdmin>>,
  code: string,
  message: string,
): void => {
  if (result.ok) {
    throw new Error(`Expected ${code}, but the command succeeded.`);
  }
  expect(adminErrorSchema.parse(result.error)).toStrictEqual({ code, message });
};

export const tokenFromLink = (url: string) => {
  const token = new URL(url).searchParams.get('token');
  if (!token) {
    throw new Error(`No token in ${url}`);
  }
  return token;
};

export const resetPasswordWith = async (token: string, newPassword: string) => {
  await resetRateLimits();
  return post('reset-password', { newPassword, token });
};

export const setActiveOrganization = async (token: string, organizationId: string) => {
  const response = await post('organization/set-active', { organizationId }, { token });
  expect({ status: response.status }).toStrictEqual({ status: 200 });
};

export const badSignIn = async (email: string) => {
  await resetRateLimits();
  return post('sign-in/email', { email, password: 'wrong password' });
};

export const goodSignIn = async (email: string) => {
  await resetRateLimits();
  return post('sign-in/email', { email, password: 'correct horse battery staple' });
};

export const CLI_CLIENT = 'malm-cli';

export const requestDeviceCode = async () => {
  await resetRateLimits();
  const response = await post('device/code', { client_id: CLI_CLIENT });
  expect({ status: response.status }).toStrictEqual({ status: 200 });
  const code = deviceCodeResponseSchema.parse(response.body);
  expect({ interval: code.interval, expires_in: code.expires_in }).toStrictEqual({
    interval: 5,
    expires_in: 1800,
  });
  return code;
};

export const pollDeviceToken = (deviceCode: string, clientId = CLI_CLIENT) =>
  post('cli/token', { device_code: deviceCode, client_id: clientId });

export const approveDevice = (userCode: string, organizationId: string, token: string) =>
  post('cli/device/approve', { userCode, organizationId }, { token });

/**
 * The approval page's calls: same-origin fetch, no bearer token, and the session
 * cookie the sign-in response set. `origin` is BETTER_AUTH_URL in production;
 * the test server listens on another port, so it sends that trusted origin.
 */
export const pageRequest = async (
  path: string,
  options: { method?: 'GET' | 'POST'; cookie?: string; body?: unknown; origin?: string } = {},
) => {
  const response = await fetch(`${origin}${path}`, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers: {
      origin: options.origin ?? baseUrl,
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return {
    status: response.status,
    body: await response.json(),
    cookies: response.headers.getSetCookie(),
  };
};

/** Signs in the way the page does and returns the cookie for its later calls. */
export const signInForPage = async (email: string) => {
  await resetRateLimits();
  const response = await pageRequest('/api/auth/sign-in/email', {
    method: 'POST',
    body: { email, password: 'correct horse battery staple' },
  });
  expect({ status: response.status }).toStrictEqual({ status: 200 });
  return cookieHeader(response.cookies);
};

/** Requests a device code, approves it for one organization and exchanges it once. */
export const cliPairFor = async (userToken: string, organizationId: string) => {
  const code = await requestDeviceCode();
  const approved = await approveDevice(code.user_code, organizationId, userToken);
  expect({ status: approved.status }).toStrictEqual({ status: 200 });
  const polled = await pollDeviceToken(code.device_code);
  expect({ status: polled.status }).toStrictEqual({ status: 200 });
  return cliTokenPairSchema.parse(polled.body);
};

/** Polls an approved code once and returns the pair plus the org it is bound to. */
export const approvedCliPair = async (label: string) => {
  const user = await signUp(`cli-${label}`);
  const organization = await createOrganizationFor(
    user.user.id,
    `Found231a ${label} ${suffix}`,
    `found231a-${label}-${suffix}`,
  );
  return { user, organization, pair: await cliPairFor(user.token, organization.id) };
};

export const createOrganizationKey = async (
  userId: string,
  organizationId: string,
  name = 'continuous integration',
) => {
  const { builtInAuth } = fixture();
  return builtInAuth.createOrganizationApiKey(organizationId, userId, name);
};

export const meWithKey = async (key: string) => {
  const response = await fetch(`${origin}/v1/me`, {
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.status, body: await response.json() };
};

export const productOrganizationId = async (orgId: string) => {
  const { db } = fixture();
  const result = await db.execute<{ id: string }>(
    sql`SELECT id FROM malm.organizations WHERE id = ${orgId}::uuid`,
  );
  return result.rows[0]?.id;
};

export const cliCredential = (token: string, details = false) => ({
  authorization: `Bearer ${token}`,
  'malm-credential-type': 'oauth',
  ...(details ? { 'malm-identity-details': '1' } : {}),
});

/** Fetches one built-in page without running its script. */
export const fetchPage = async (path: string) => {
  const response = await fetch(`${origin}${path}`);
  return { response, html: await response.text() };
};

export const inviteWithOperator = async (organizationId: string, email: string, role = 'member') =>
  adminOutput(
    adminInviteOutputSchema,
    await runAuthAdmin(
      ['invite', '--org', organizationId, '--email', email, '--role', role],
      adminEnv(),
    ),
  );

/** The accept page's invite-only account creation: no email, session created. */
export const registerFromInvitation = async (invitationId: string, label: string) => {
  await resetRateLimits();
  const response = await pageRequest('/api/auth/invitation/register', {
    method: 'POST',
    body: { invitationId, name: `User ${label}`, password: 'correct horse battery staple' },
  });
  expect({ status: response.status }).toStrictEqual({ status: 200 });
  return { ...signUpResponseSchema.parse(response.body), cookie: cookieHeader(response.cookies) };
};

export const acceptForPage = (invitationId: string, cookie: string) =>
  pageRequest('/api/auth/organization/accept-invitation', {
    method: 'POST',
    cookie,
    body: { invitationId },
  });

/** Starts the isolated database and servers the built-in auth suites share. */
export const useBuiltInAuthServer = () => {
  beforeAll(async () => {
    if (!dbUrl) {
      return;
    }
    suiteDatabase = await createSuiteDatabase('auth');
    url = suiteDatabase.url;
    outbound = [];
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
      const target =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!target.startsWith('http://127.0.0.1:')) {
        outbound.push(target);
      }
      return originalFetch(input, init);
    };
    db = openDatabase(url);
    await db.execute(
      sql`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='malm_api') THEN CREATE ROLE malm_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`,
    );
    await migrate(url);
    for (const name of ['malm_api', 'malm_auth']) {
      const role = await db.execute<{ statement: string }>(
        sql`SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', ${name}::text, ${password}::text) AS statement`,
      );
      const statement = role.rows[0];
      expect.assert(statement);
      await db.execute(sql.raw(statement.statement));
    }
    runtime = openDatabase(roleUrl(url, 'malm_api'));
    builtInAuth = await createBuiltInAuth({
      databaseUrl: roleUrl(url, 'malm_auth'),
      secret,
      baseUrl,
    });
    servers = await buildServers({
      pool: runtime,
      builtInAuth: { handler: builtInAuth.handler, signInOrigins: [baseUrl] },
      verifyBuiltInApiKey: builtInAuth.verifyApiKey,
      builtInApiKeys: {
        create: builtInAuth.createOrganizationApiKey,
        list: builtInAuth.listOrganizationApiKeys,
        revoke: builtInAuth.revokeOrganizationApiKey,
      },
      builtInCli: {
        verify: builtInAuth.verifyCliAccessToken,
        userIdentity: builtInAuth.cliIdentity,
        requireAdmin: builtInAuth.requireCliAdmin,
      },
    });
    origin = await servers.publicApi.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    if (!dbUrl) {
      return;
    }
    await servers?.publicApi.close();
    await servers?.privateApi.close();
    await servers?.telemetry.shutdown();
    await builtInAuth?.close();
    if (db) {
      await db.execute(sql`DELETE FROM malm.evaluations WHERE name LIKE ${`Found230%${suffix}%`}`);
      await db.execute(sql`DELETE FROM auth.organization WHERE name LIKE ${`Found230%`}`);
      await db.$client.end();
    }
    await runtime?.$client.end();
    await suiteDatabase?.drop();
  });
};
