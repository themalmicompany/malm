import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { runAuthAdmin } from '../../apps/api/src/auth/built-in/admin.ts';
import { createBuiltInAuth } from '../../apps/api/src/auth/built-in/index.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import {
  generateAdminPassword,
  generateServerAdmin,
} from '../../apps/cli/src/server/lifecycle/admin.ts';
import { adminPasswordOutputSchema } from './built-in-auth.schema.ts';
import { adminOutput, expectAdminError } from './built-in-auth.fixture.ts';
import {
  createSuiteDatabase,
  dbUrl,
  ensureApiRole,
} from '../support/disposable-postgres.fixture.ts';

const origin = 'http://127.0.0.1:18427';
const secret = 'server-up-admin-integration-secret-32';

test.skipIf(!dbUrl)(
  'create-admin sets the generated password, returns an organization API key that works, and a rerun keeps the password',
  async ({ onTestFinished }) => {
    const suite = await createSuiteDatabase('server-up-admin');
    onTestFinished(suite.drop);
    const database = new URL(suite.url);
    const admin = openDatabase(database.href);
    onTestFinished(() => admin.$client.end());
    await ensureApiRole(admin);
    await migrate(database.href);
    await admin.execute(sql`ALTER ROLE malm_api LOGIN PASSWORD 'integration-test'`);
    await admin.execute(sql`ALTER ROLE malm_auth LOGIN PASSWORD 'integration-test'`);
    const roleUrl = (role: 'malm_api' | 'malm_auth') => {
      const url = new URL(database);
      url.username = role;
      url.password = 'integration-test';
      return url.href;
    };
    const runtime = openDatabase(roleUrl('malm_api'));
    onTestFinished(() => runtime.$client.end());
    const auth = await createBuiltInAuth({
      databaseUrl: roleUrl('malm_auth'),
      secret,
      baseUrl: origin,
    });
    onTestFinished(() => auth.close());
    const { publicApi, privateApi, telemetry } = await buildServers({
      ...unusedBuiltIn,
      pool: runtime,
      builtInAuth: { handler: auth.handler, signInOrigins: [origin] },
      verifyBuiltInApiKey: auth.verifyApiKey,
      builtInCli: {
        verify: auth.verifyCliAccessToken,
        userIdentity: auth.cliIdentity,
        requireAdmin: auth.requireCliAdmin,
      },
    });
    onTestFinished(async () => {
      try {
        await Promise.all([publicApi.close(), privateApi.close()]);
      } finally {
        await telemetry.shutdown();
      }
    });
    await publicApi.listen({ host: '127.0.0.1', port: Number(new URL(origin).port) });

    const identity = generateServerAdmin();
    const password = generateAdminPassword();
    const env = {
      AUTH_DATABASE_URL: roleUrl('malm_auth'),
      BETTER_AUTH_SECRET: secret,
      BETTER_AUTH_URL: origin,
    };
    const createAdmin = (stdin: string) =>
      runAuthAdmin(
        [
          'create-admin',
          '--email',
          identity.email,
          '--name',
          identity.name,
          '--org',
          identity.org,
          '--slug',
          identity.slug ?? '',
          '--password-source',
          'stdin',
        ],
        env,
        () => Promise.resolve(stdin),
      );

    // A password the auth config refuses is rejected before any user or organization exists.
    expectAdminError(
      await createAdmin('short'),
      'PASSWORD_LENGTH',
      'The password must be 8 to 128 characters.',
    );
    const users = await admin.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM auth."user" WHERE email = ${identity.email}`,
    );
    expect(users.rows).toStrictEqual([{ count: 0 }]);

    const created = adminOutput(adminPasswordOutputSchema, await createAdmin(password));
    expect(created).toStrictEqual({
      command: 'create-admin',
      organization: { id: created.organization.id, name: identity.org, slug: identity.slug },
      membership: { role: 'owner' },
      passwordSet: true,
      apiKey: created.apiKey,
    });
    expect(created.apiKey).toMatch(/^malm_/u);
    const me = (key: string) =>
      fetch(`${origin}/v1/me`, { headers: { authorization: `Bearer ${key}` } });
    const response = await me(created.apiKey);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      actor: { kind: 'api-key' },
      organization: { id: created.organization.id },
    });

    // A rerun adds no second admin, never replaces the password, returns a working key and revokes the old one.
    const rerun = adminOutput(adminPasswordOutputSchema, await createAdmin('another-password-123'));
    expect({ id: rerun.organization.id, passwordSet: rerun.passwordSet }).toStrictEqual({
      id: created.organization.id,
      passwordSet: false,
    });
    expect((await me(rerun.apiKey)).status).toBe(200);
    expect((await me(created.apiKey)).status).toBe(401);

    // The generated password is for the web UI: only the first one signs in.
    const signIn = (candidate: string) =>
      fetch(`${origin}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ email: identity.email, password: candidate }),
      });
    expect((await signIn(password)).status).toBe(200);
    expect((await signIn('another-password-123')).status).toBe(401);
  },
);
