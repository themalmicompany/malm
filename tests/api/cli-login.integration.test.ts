import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { runAuthAdmin } from '../../apps/api/src/auth/built-in/admin.ts';
import { createBuiltInAuth } from '../../apps/api/src/auth/built-in/index.ts';
import { migrate } from '../../apps/api/src/database/migrate.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import { adminCreateOutputSchema, pageOrganizationListSchema } from './built-in-auth.schema.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';
import {
  dbUrl,
  createSuiteDatabase,
  ensureApiRole,
} from '../support/disposable-postgres.fixture.ts';

const origin = 'http://127.0.0.1:18426';
const secret = 'cli-login-integration-test-secret';
const email = 'cli-login@example.test';
const name = 'CLI Login Test';
const password = 'synthetic-cli-login-password';

test.skipIf(!dbUrl)(
  'packaged CLI signs in, identifies the user, and denies whoami after logout',
  async ({ onTestFinished }) => {
    const cliEntry = process.env['MALM_TEST_CLI_ENTRY'];
    const bus = process.env['DBUS_SESSION_BUS_ADDRESS'];
    expect.assert(cliEntry && bus, 'Provide a packaged CLI and a private D-Bus session.');
    expect.assert(
      !Object.keys(process.env).some((key) => key.startsWith('PG')),
      'Unset PG environment variables before using the disposable PostgreSQL fixture.',
    );
    const suite = await createSuiteDatabase('cli-login');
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

    const created = await runAuthAdmin(
      ['create-admin', '--email', email, '--name', 'CLI Login', '--org', name],
      {
        AUTH_DATABASE_URL: roleUrl('malm_auth'),
        BETTER_AUTH_SECRET: secret,
        BETTER_AUTH_URL: origin,
      },
    );
    expect.assert(created.ok, 'The synthetic organization owner should be provisioned.');
    const owner = adminCreateOutputSchema.parse(created.output);
    const post = (path: string, body: object, cookie?: string) =>
      fetch(`${origin}/api/auth/${path}`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
    const token = new URL(owner.setPasswordUrl).searchParams.get('token');
    expect.assert(token);
    const reset = await post('reset-password', { token, newPassword: password });
    expect({ status: reset.status, body: await reset.json() }).toStrictEqual({
      status: 200,
      body: { status: true },
    });
    const signedIn = await post('sign-in/email', { email, password });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers
      .getSetCookie()
      .map((entry) => entry.split(';')[0])
      .join('; ');
    expect(Boolean(cookie)).toBe(true);
    await signedIn.body?.cancel();

    const home = await mkdtemp(join(tmpdir(), 'malm-cli-login-'));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const profile = `cli-login-test-${randomUUID()}`;
    const cliArgs = [
      '--json',
      '--api-origin',
      origin,
      '--allow-loopback-http',
      '--profile',
      profile,
    ];
    const cliOptions = {
      cwd: home,
      env: { HOME: home, MALM_HOME: home, DBUS_SESSION_BUS_ADDRESS: bus },
      timeout: 20_000,
    };
    const run = (command: string, onPrompt?: (stderr: string) => void) =>
      new Promise<{ code: number | string; output: unknown }>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [cliEntry, ...cliArgs, command],
          cliOptions,
          (error, stdout) => {
            try {
              const output: unknown = JSON.parse(stdout);
              resolve({ code: error?.signal ?? error?.code ?? 0, output });
            } catch {
              reject(new Error(`Packaged CLI ${command} exited without JSON output.`));
            }
          },
        );
        let stderr = '';
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk;
          onPrompt?.(stderr);
        });
        onTestFinished(() => {
          child.kill();
        });
      });

    const devicePrompt = /^Open (\S+) and enter code ([A-Za-z0-9-]+)\.$/m;
    let loginStderr = '';
    const login = run('login', (stderr) => {
      loginStderr = stderr;
    });
    // Keep the rejection handled while the browser-side requests are in progress.
    void login.catch(() => {});
    await expect
      .poll(() => devicePrompt.test(loginStderr), {
        timeout: 5_000,
        message: 'login should print its device approval URL and code',
      })
      .toBe(true);
    const [, verificationUrl, userCode] = devicePrompt.exec(loginStderr) ?? [];
    expect.assert(verificationUrl && userCode);
    expect(verificationUrl).toBe(`${origin}/device`);

    // Follow the approval page's cookie-backed calls with the code printed by the CLI.
    const claim = await fetch(
      `${origin}/api/auth/device?user_code=${encodeURIComponent(userCode)}`,
      {
        headers: { origin, cookie },
      },
    );
    expect({ status: claim.status, body: await claim.json() }).toStrictEqual({
      status: 200,
      body: { user_code: userCode, status: 'pending', client_id: 'malm-cli', scope: null },
    });
    const organizations = await fetch(`${origin}/api/auth/organization/list`, {
      headers: { origin, cookie },
    });
    expect(organizations.status).toBe(200);
    const choices = pageOrganizationListSchema.parse(await organizations.json());
    expect(choices.map(({ id, name }) => ({ id, name }))).toStrictEqual([
      { id: owner.organization.id, name },
    ]);
    const approval = await post(
      'cli/device/approve',
      {
        userCode,
        organizationId: owner.organization.id,
      },
      cookie,
    );
    expect({ status: approval.status, body: await approval.json() }).toStrictEqual({
      status: 200,
      body: { user_code: userCode, status: 'approved', organization_id: owner.organization.id },
    });

    const { rows } = await admin.execute<{ id: string }>(
      sql`SELECT id FROM malm.organizations WHERE id = ${owner.organization.id}::uuid`,
    );
    expect.assert(rows[0]);
    const success = (data: object, next: string) => ({
      code: 0,
      output: { schema_version: '2.0.0', ok: true, data, next },
    });
    const identity = {
      profile,
      origin,
      actor: { kind: 'user', id: owner.user.id },
      email,
      role: 'org:admin',
      organization: { id: rows[0].id, name, status: 'active' },
    };
    expect(await login).toStrictEqual(
      success(identity, 'Run malm eval setup --init in an evaluation project.'),
    );
    expect(await run('whoami')).toStrictEqual(
      success(identity, 'Run malm eval list to see this organization’s evaluations.'),
    );
    const familyRevocation = async () =>
      (
        await admin.execute<{ revoked: boolean }>(sql`
          SELECT revoked_at IS NOT NULL AS revoked
          FROM auth.cli_token_family
          WHERE user_id = ${owner.user.id}
        `)
      ).rows;
    expect(await familyRevocation()).toStrictEqual([{ revoked: false }]);
    expect(await run('logout')).toStrictEqual(
      success(
        { profile, signed_out: true, server_revocation: 'revoked' },
        'Run malm login to sign in again.',
      ),
    );
    expect(await familyRevocation()).toStrictEqual([{ revoked: true }]);
    expect(await run('whoami')).toMatchObject({
      code: 1,
      output: {
        schema_version: '2.0.0',
        ok: false,
        error: { code: 'NOT_SIGNED_IN' },
      },
    });
    const anonymous = await fetch(`${origin}/v1/me`);
    expect({ status: anonymous.status, body: await anonymous.json() }).toMatchObject({
      status: 401,
      body: { error: { code: 'ORG_AUTH_REQUIRED' } },
    });
  },
);
