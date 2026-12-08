import { readFile } from 'node:fs/promises';
import { describe, expect, test, vi } from 'vitest';
import { serverUp } from '../../apps/cli/src/server/lifecycle.ts';
import { kubectlImage } from '../../apps/cli/src/server/images.ts';
import { serverStatePath } from '../../apps/cli/src/server/state.ts';

import {
  useServerEnvironment,
  adminLink,
  adminLine,
  runner,
  defaultRespond,
  source,
  kubectlBase,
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

describe('server up', () => {
  test('omits the admin step when no admin options are supplied', async () => {
    const { calls, run } = runner(defaultRespond);
    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    expect(result.admin).toBeNull();
    expect(calls.some((argv) => argv.includes(kubectlImage) && argv.includes('exec'))).toBe(false);
    expect(result.next.at(-1)).toContain('--admin-email');
  });

  test('requires all three admin options together', async () => {
    const { calls, run } = runner(defaultRespond);
    await expect(
      serverUp({ source, adminEmail: 'admin@example.com' }, { run }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' });
    expect(calls).toStrictEqual([]);
  });

  test('reports a missing built-in admin entry with a stable code', async () => {
    const { run } = runner((argv, calls) =>
      argv.includes(kubectlImage) && argv.includes('exec')
        ? {
            code: 1,
            stderr:
              "Error: Cannot find module '/app/dist/auth/built-in/admin.js'\n    at Module._resolveFilename",
          }
        : defaultRespond(argv, calls),
    );
    const failure = await serverUp(
      { source, adminEmail: 'admin@example.com', adminName: 'Ada Admin', adminOrg: 'Acme' },
      { run, portInUse: () => Promise.resolve(false) },
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'ADMIN_ENTRY_MISSING' });
    expect(JSON.stringify(failure)).toContain('Cannot find module');
  });

  test('passes the admin JSON error through without the set-password stdout', async () => {
    const adminError = JSON.stringify({
      code: 'AUTH_ROLE_REQUIRED',
      message: 'The organization needs an owner.',
    });
    const { run } = runner((argv, calls) =>
      argv.includes(kubectlImage) && argv.includes('exec')
        ? { code: 1, stdout: `${adminLine}\n`, stderr: `${adminError}\n` }
        : defaultRespond(argv, calls),
    );
    let failure: unknown;
    try {
      await serverUp(
        { source, adminEmail: 'admin@example.com', adminName: 'Ada Admin', adminOrg: 'Acme' },
        { run, portInUse: () => Promise.resolve(false) },
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: 'ADMIN_CREATE_FAILED',
      message: 'The organization needs an owner.',
      details: {
        admin_code: 'AUTH_ROLE_REQUIRED',
        admin_message: 'The organization needs an owner.',
      },
    });
    expect(JSON.stringify(failure)).not.toContain(adminLink);
    expect(JSON.stringify(failure)).not.toContain('private-fixture-token');
  });

  test('returns the set-password link once and never writes it to a log', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { run } = runner(defaultRespond);
    const result = await serverUp(
      { source, adminEmail: 'admin@example.com', adminName: 'Ada Admin', adminOrg: 'Acme' },
      { run, portInUse: () => Promise.resolve(false) },
    );
    expect(result.admin?.set_password_url).toBe(adminLink);
    expect(JSON.stringify(result).split(adminLink)).toHaveLength(2);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    const stored = await readFile(serverStatePath(), 'utf8');
    expect(stored).toContain('admin@example.com');
    expect(stored).not.toContain(adminLink);
    expect(stored).not.toContain('private-fixture-token');
  });

  test('records the admin slug when given and passes it to create-admin', async () => {
    const { calls, run } = runner(defaultRespond);
    await serverUp(
      {
        source,
        adminEmail: 'admin@example.com',
        adminName: 'Ada Admin',
        adminOrg: 'Acme',
        adminSlug: 'acme-team',
      },
      { run, portInUse: () => Promise.resolve(false) },
    );
    expect(calls.at(-1)).toStrictEqual([
      ...kubectlBase(),
      'exec',
      'deploy/malm-api',
      '--',
      'node',
      'dist/auth/built-in/admin.js',
      'create-admin',
      '--email',
      'admin@example.com',
      '--name',
      'Ada Admin',
      '--org',
      'Acme',
      '--slug',
      'acme-team',
    ]);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      admin: {
        email: 'admin@example.com',
        name: 'Ada Admin',
        org: 'Acme',
        slug: 'acme-team',
      },
    });
  });
});
