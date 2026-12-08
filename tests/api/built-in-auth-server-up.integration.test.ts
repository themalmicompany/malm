import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { runAuthAdmin } from '../../apps/api/src/auth/built-in/admin.ts';
import { createBuiltInAuth } from '../../apps/api/src/auth/built-in/index.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { whoAmI } from '../../apps/cli/src/api-client/account.ts';
import {
  generateAdminPassword,
  generateServerAdmin,
} from '../../apps/cli/src/server/lifecycle/admin.ts';
import type * as signInModule from '../../apps/cli/src/server/lifecycle/sign-in.ts';
import { adminPasswordOutputSchema } from './built-in-auth.schema.ts';
import { adminOutput, expectAdminError } from './built-in-auth.fixture.ts';
import {
  createSuiteDatabase,
  dbUrl,
  ensureApiRole,
} from '../support/disposable-postgres.fixture.ts';

const saved = vi.hoisted(() => new Map<string, string>());
vi.mock('../../apps/cli/src/credentials/credentials.ts', () => ({
  assertCredentialStoreUsable: () => Promise.resolve(),
  readCredentialProfile: (name: string) => {
    const value = saved.get(name);
    return Promise.resolve(
      value ? { status: 'available', source: 'credential_store', value } : { status: 'missing' },
    );
  },
  writeCredentialProfile: (name: string, value: string) => {
    saved.set(name, value);
    return Promise.resolve();
  },
}));

const origin = 'http://127.0.0.1:18427';
const secret = 'server-up-admin-integration-secret-32';

test.skipIf(!dbUrl)(
  'the generated admin is created with its password, rerun keeps it, and the CLI signs in with it',
  async ({ onTestFinished }) => {
    // The real sign-in, not the setup-file stand-in that mocked-runner suites use.
    const { signInAsAdmin } = await vi.importActual<typeof signInModule>(
      '../../apps/cli/src/server/lifecycle/sign-in.ts',
    );
    const home = await mkdtemp(join(tmpdir(), 'malm-server-up-admin-'));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    vi.stubEnv('MALM_HOME', home);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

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
    });

    // A rerun adds no second admin and never replaces the password it already holds.
    const rerun = adminOutput(adminPasswordOutputSchema, await createAdmin('another-password-123'));
    expect({ id: rerun.organization.id, passwordSet: rerun.passwordSet }).toStrictEqual({
      id: created.organization.id,
      passwordSet: false,
    });

    expect(
      await signInAsAdmin(origin, {
        email: identity.email,
        password: 'another-password-123',
        organizationId: created.organization.id,
      }),
    ).toMatchObject({ signed_in: false });
    expect(saved.size).toBe(0);

    expect(
      await signInAsAdmin(origin, {
        email: identity.email,
        password,
        organizationId: created.organization.id,
      }),
    ).toStrictEqual({ signed_in: true });
    const account = await whoAmI({
      apiOrigin: origin,
      profile: 'default',
      allowLoopbackHttp: true,
    });
    expect({
      email: account.email,
      role: account.role,
      organization: account.organization.id,
    }).toStrictEqual({
      email: identity.email,
      role: 'org:admin',
      organization: created.organization.id,
    });
  },
);
