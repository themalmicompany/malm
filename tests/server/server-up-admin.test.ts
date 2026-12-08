import { readFile } from 'node:fs/promises';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { printAdminPassword } from '../../apps/cli/src/server/commands.ts';
import { serverUp } from '../../apps/cli/src/server/lifecycle.ts';
import type { signInAsAdmin } from '../../apps/cli/src/server/lifecycle/sign-in.ts';
import { kubectlImage } from '../../apps/cli/src/server/images.ts';
import { serverStatePath } from '../../apps/cli/src/server/state.ts';

import {
  useServerEnvironment,
  adminLine,
  runner,
  defaultRespond,
  seedState,
  source,
} from './server.fixture.ts';

const boundary = vi.hoisted(() => ({
  remove: vi.fn(),
  list: vi.fn<() => Promise<string[]>>(() => Promise.resolve([])),
}));
vi.mock('../../apps/cli/src/credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: boundary.list,
}));

useServerEnvironment();

const signIn = vi.fn<typeof signInAsAdmin>(() => Promise.resolve({ signed_in: true }));
beforeEach(() => signIn.mockClear());

const isAdminExec = (argv: string[]) => argv.includes(kubectlImage) && argv.includes('exec');

describe('server up admin', () => {
  test('creates the generated admin with its password on stdin only, signs the CLI in and returns the password once', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { calls, inputs, run } = runner(defaultRespond);
    const result = await serverUp(
      { source },
      { run, signIn, portInUse: () => Promise.resolve(false) },
    );

    const password = result.admin?.password ?? '';
    expect(password).toMatch(/^[A-Za-z0-9_-]{24}$/u);
    expect(result.admin).toStrictEqual({
      email: 'admin@malm.local',
      password,
      signed_in: true,
    });
    expect(result.next).toStrictEqual([]);
    expect(signIn).toHaveBeenLastCalledWith('http://127.0.0.1:3100', {
      email: 'admin@malm.local',
      password,
      organizationId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    });

    const exec = calls.findIndex(isAdminExec);
    expect(inputs[exec]).toBe(`${password}\n`);
    expect(JSON.stringify(calls)).not.toContain(password);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    const stored = await readFile(serverStatePath(), 'utf8');
    expect(stored).toContain('admin@malm.local');
    expect(stored).not.toContain(password);
  });

  test('finishes without a sign-in when the credential store is unavailable and says how to sign in', async () => {
    signIn.mockResolvedValueOnce({
      signed_in: false,
      warning: 'This CLI is not signed in. Run malm login.',
    });
    const { run } = runner(defaultRespond);
    const result = await serverUp(
      { source },
      { run, signIn, portInUse: () => Promise.resolve(false) },
    );
    expect(result.admin).toMatchObject({ email: 'admin@malm.local', signed_in: false });
    expect(result.warnings).toContain('This CLI is not signed in. Run malm login.');
  });

  test('a rerun on a finished install creates no second admin and prints no password', async () => {
    await seedState({
      admin: { email: 'admin@malm.local', name: 'Malm Admin', org: 'Malm 1a2b3c' },
    });
    const { calls, run } = runner(defaultRespond);
    const result = await serverUp(
      { source },
      { run, signIn, portInUse: () => Promise.resolve(false) },
    );
    expect(calls.some(isAdminExec)).toBe(false);
    expect(result.admin).toBeNull();
    expect(signIn).not.toHaveBeenCalled();
  });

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
    const result = await serverUp(
      { source },
      { run, signIn, portInUse: () => Promise.resolve(false) },
    );
    expect(result.admin).toBeNull();
    expect(result.next).toStrictEqual([
      'The admin already has a password, and Malm cannot show it again. If you lost it, run malm server reset.',
    ]);
    expect(signIn).not.toHaveBeenCalled();
  });

  test('shows the password on stderr in human mode only, never on stdout or in a json run', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const admin = { email: 'admin@malm.local', password: 'p4ssw0rd-example', signed_in: true };
    printAdminPassword('json', admin);
    printAdminPassword('human', null);
    expect(stderr).not.toHaveBeenCalled();
    printAdminPassword('human', admin);
    expect(stderr.mock.calls.join('')).toContain('Admin password: p4ssw0rd-example');
    expect(stdout).not.toHaveBeenCalled();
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
      { run, signIn, portInUse: () => Promise.resolve(false) },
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
      { run, signIn, portInUse: () => Promise.resolve(false) },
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
