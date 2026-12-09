import { readFile, stat, writeFile } from 'node:fs/promises';
import { describe, expect, test, vi } from 'vitest';
import { printAdminPassword } from '../../apps/cli/src/server/commands.ts';
import { printResult } from '../../apps/cli/src/presentation.ts';
import { serverUp } from '../../apps/cli/src/server/lifecycle.ts';
import { loadAccount } from '../../apps/cli/src/api-client/account.ts';
import { fixtureAdminApiKey, localApi } from '../../apps/cli/src/server/registry.fixture.ts';
import { kubectlEntrypoint } from '../../apps/cli/src/server/images.ts';
import { readServerApiKey, serverApiKeyPath } from '../../apps/cli/src/server/api-key-file.ts';
import { serverStatePath } from '../../apps/cli/src/server/state.ts';

import {
  useServerEnvironment,
  adminLine,
  runner,
  defaultRespond,
  seedApiKey,
  seedState,
  source,
} from './server.fixture.ts';

useServerEnvironment();

const localOptions = { profile: 'default', allowLoopbackHttp: false };

const isAdminExec = (argv: string[]) => argv.includes(kubectlEntrypoint) && argv.includes('exec');

describe('server up admin', () => {
  test('creates the generated admin with its password on stdin, saves the API key user-only and prints the password once', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { calls, inputs, run } = runner(defaultRespond);
    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });

    const password = result.admin?.password ?? '';
    expect(password).toMatch(/^[A-Za-z0-9_-]{24}$/u);
    expect(result.admin).toStrictEqual({ email: 'admin@malm.local', password });
    expect(result.next).toStrictEqual([]);

    const exec = calls.findIndex(isAdminExec);
    expect(inputs[exec]).toBe(`${password}\n`);
    expect(JSON.stringify(calls)).not.toContain(password);
    expect(JSON.stringify(calls)).not.toContain(fixtureAdminApiKey);
    expect(JSON.stringify(result)).not.toContain(fixtureAdminApiKey);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    const stored = await readFile(serverStatePath(), 'utf8');
    expect(stored).toContain('admin@malm.local');
    expect(stored).not.toContain(password);
    expect(stored).not.toContain(fixtureAdminApiKey);
    expect(await readFile(serverApiKeyPath(), 'utf8')).toBe(`${fixtureAdminApiKey}\n`);
    expect((await stat(serverApiKeyPath())).mode & 0o777).toBe(0o600);
  });

  test('the CLI sends the saved key to the local server without the keychain', async () => {
    const { port, authorizations } = await localApi(fixtureAdminApiKey);
    const { run } = runner(defaultRespond);
    await serverUp({ source, port }, { run, portInUse: () => Promise.resolve(false) });
    const account = await loadAccount(localOptions);
    expect(account.key).toBe(fixtureAdminApiKey);
    expect(authorizations).toStrictEqual([`Bearer ${fixtureAdminApiKey}`]);
  });

  test('the local key is checked against --org', async () => {
    const { port } = await localApi(fixtureAdminApiKey);
    const { run } = runner(defaultRespond);
    await serverUp({ source, port }, { run, portInUse: () => Promise.resolve(false) });
    await expect(
      loadAccount({ ...localOptions, org: '20000000-0000-4000-8000-000000000002' }),
    ).rejects.toMatchObject({ code: 'ORGANIZATION_MISMATCH' });
  });

  test('a refused local key points at server up, and up replaces it without a new password', async () => {
    const { port } = await localApi(fixtureAdminApiKey);
    await seedApiKey();
    await seedState({
      port,
      admin: { email: 'admin@malm.local', name: 'Malm Admin', org: 'Malm 1a2b3c' },
    });
    await expect(loadAccount(localOptions)).rejects.toMatchObject({
      code: 'ORG_API_KEY_INVALID',
      hint: 'The local server refused its saved API key. Run malm server up to save a new one.',
    });

    const { calls, run } = runner((argv, seen) =>
      isAdminExec(argv)
        ? { stdout: `${JSON.stringify({ ...JSON.parse(adminLine), passwordSet: false })}\n` }
        : defaultRespond(argv, seen),
    );
    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    expect(calls.filter(isAdminExec)).toHaveLength(1);
    expect(result.admin).toBeNull();
    expect(JSON.stringify(calls)).not.toContain(fixtureAdminApiKey);
    expect((await stat(serverApiKeyPath())).mode & 0o777).toBe(0o600);
    expect((await loadAccount(localOptions)).key).toBe(fixtureAdminApiKey);
  });

  test('up fails without minting a key when the local API answers 500', async () => {
    const { port } = await localApi(fixtureAdminApiKey, 500);
    await seedApiKey();
    await seedState({
      port,
      admin: { email: 'admin@malm.local', name: 'Malm Admin', org: 'Malm 1a2b3c' },
    });
    const before = await readFile(serverApiKeyPath());
    const { calls, run } = runner(defaultRespond);
    await expect(
      serverUp({ source }, { run, portInUse: () => Promise.resolve(false) }),
    ).rejects.toThrow();
    expect(calls.some(isAdminExec)).toBe(false);
    expect(await readFile(serverApiKeyPath())).toStrictEqual(before);
  });

  test('a lost key file is reported, not replaced by a keychain sign-in', async () => {
    await seedState();
    await expect(loadAccount(localOptions)).rejects.toMatchObject({
      code: 'CREDENTIAL_UNAVAILABLE',
    });
  });

  test('a rerun on a finished install creates no second admin and keeps its key', async () => {
    const { port } = await localApi('malm_fixture-saved-key');
    await seedApiKey();
    await seedState({
      port,
      admin: { email: 'admin@malm.local', name: 'Malm Admin', org: 'Malm 1a2b3c' },
    });
    const { calls, run } = runner(defaultRespond);
    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    expect(calls.some(isAdminExec)).toBe(false);
    expect(result.admin).toBeNull();
    expect(await readServerApiKey()).toBe('malm_fixture-saved-key');
  });

  test.each([
    ['lost', undefined],
    ['emptied', ''],
  ])(
    'a ready install that %s its key file gets a new key without a new password',
    async (_, file) => {
      await seedState({
        admin: { email: 'admin@malm.local', name: 'Malm Admin', org: 'Malm 1a2b3c' },
      });
      if (file !== undefined) {
        await writeFile(serverApiKeyPath(), file);
      }
      const { run } = runner((argv, calls) =>
        isAdminExec(argv)
          ? { stdout: `${JSON.stringify({ ...JSON.parse(adminLine), passwordSet: false })}\n` }
          : defaultRespond(argv, calls),
      );
      const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
      expect(result.admin).toBeNull();
      expect(await readServerApiKey()).toBe(fixtureAdminApiKey);
    },
  );

  test('resumes an interrupted admin step without printing a password the admin already holds', async () => {
    await seedState({
      status: 'in_progress',
      admin: { email: 'admin@malm.local', name: 'Malm Admin', org: 'Malm 1a2b3c' },
    });
    const { run } = runner((argv, calls) =>
      isAdminExec(argv)
        ? { stdout: `${JSON.stringify({ ...JSON.parse(adminLine), passwordSet: false })}\n` }
        : defaultRespond(argv, calls),
    );
    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    expect(result.admin).toBeNull();
    expect(result.next).toStrictEqual([
      'The admin already has a password, and Malm cannot show it again. If you lost it, run malm server reset.',
    ]);
  });

  test('shows the password once on stderr in every mode and keeps it out of the --json result', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const password = 'p4ssw0rd-example';
    const shown = printAdminPassword({
      origin: 'http://127.0.0.1:3100',
      admin: { email: 'admin@malm.local', password },
    });
    printResult(shown, 'json', { title: 'Local Malm server is running', next: 'Sign in.' });
    expect(stderr.mock.calls.join('')).toContain(`Admin password: ${password}`);
    const printed = stdout.mock.calls.join('');
    expect(printed).not.toContain(password);
    expect(shown).toStrictEqual({
      origin: 'http://127.0.0.1:3100',
      admin: { email: 'admin@malm.local' },
    });
  });

  test('a cluster deleted outside Malm is rebuilt by up, which saves a new key and shows the new password', async () => {
    const { port } = await localApi(fixtureAdminApiKey);
    await seedApiKey();
    await seedState({
      port,
      admin: { email: 'admin@malm.local', name: 'Malm Admin', org: 'Malm 1a2b3c' },
    });
    const { calls, run } = runner(defaultRespond);
    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    expect(calls.some((argv) => argv.includes('cluster') && argv.includes('create'))).toBe(true);
    expect(calls.filter(isAdminExec)).toHaveLength(1);
    expect(result.admin?.email).toBe('admin@malm.local');
    expect(await readServerApiKey()).toBe(fixtureAdminApiKey);
    expect((await stat(serverApiKeyPath())).mode & 0o777).toBe(0o600);
  });

  test('an inactive local organization is resumed by up, which saves a new key', async () => {
    const { port } = await localApi(fixtureAdminApiKey, 403, 'ORG_SUSPENDED');
    await seedApiKey();
    await seedState({
      port,
      admin: { email: 'admin@malm.local', name: 'Malm Admin', org: 'Malm 1a2b3c' },
    });
    const { calls, run } = runner(defaultRespond);
    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    const resume = calls.filter((argv) => argv.includes('deploy/malm-report-publisher'));
    expect(resume).toHaveLength(1);
    expect(resume[0]?.slice(resume[0].indexOf('--'))).toStrictEqual([
      '--',
      'env',
      'ORG_ID=3f2504e0-4f89-41d3-9a0c-0305e82c3301',
      'ORGANIZATION_ACTION=resume',
      'sh',
      '-c',
      'POLICY_DATABASE_URL="$DISPATCH_DATABASE_URL" exec node dist/auth/lifecycle/main.js',
    ]);
    expect(result.next).toStrictEqual([]);
    expect(await readServerApiKey()).toBe(fixtureAdminApiKey);
    expect(JSON.stringify(calls)).not.toContain(fixtureAdminApiKey);
  });

  test('reports a missing built-in admin entry with a stable code', async () => {
    const { run } = runner((argv, calls) =>
      isAdminExec(argv)
        ? {
            code: 1,
            stderr:
              "Error: Cannot find module '/app/dist/auth/built-in/admin.js'\n    at Module._resolveFilename",
          }
        : defaultRespond(argv, calls),
    );
    const failure = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false) },
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'ADMIN_ENTRY_MISSING' });
    expect(JSON.stringify(failure)).toContain('Cannot find module');
  });

  test('passes the admin JSON error through without the password', async () => {
    const adminError = JSON.stringify({
      code: 'AUTH_ROLE_REQUIRED',
      message: 'The organization needs an owner.',
    });
    const { inputs, calls, run } = runner((argv, seen) =>
      isAdminExec(argv) ? { code: 1, stderr: `${adminError}\n` } : defaultRespond(argv, seen),
    );
    const failure = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false) },
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'ADMIN_CREATE_FAILED',
      message: 'The organization needs an owner.',
      details: {
        admin_code: 'AUTH_ROLE_REQUIRED',
        admin_message: 'The organization needs an owner.',
      },
    });
    const password = inputs[calls.findIndex(isAdminExec)]?.trim() ?? '';
    expect(password).not.toBe('');
    expect(JSON.stringify(failure)).not.toContain(password);
  });
});
