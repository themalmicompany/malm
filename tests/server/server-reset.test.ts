import { readFile } from 'node:fs/promises';
import { describe, expect, test, vi } from 'vitest';
import { modelKeyMissingWarning } from '../../apps/cli/src/server/lifecycle.ts';
import { connectionKeysSecretName } from '../../apps/cli/src/server/connection-keys.ts';
import { resetConfirmationMessage, serverReset } from '../../apps/cli/src/server/operations.ts';
import { apiImageRepository, helmImage, kubectlImage } from '../../apps/cli/src/server/images.ts';
import { serverStatePath } from '../../apps/cli/src/server/state.ts';
import { profileEntryName } from '../../apps/cli/src/api-client/account.ts';

import {
  useServerEnvironment,
  adminLink,
  adminLine,
  replacementRegistryId,
  contentTag,
  contentImage,
  runner,
  inspectContainer,
  nodeHealthChecks,
  runningServer,
  source,
  seedState,
  seedKubeconfig,
  k3dCommand,
  helmCommand,
  kubectlBase,
  kubectlStdinBase,
  helmBase,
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

describe('server reset', () => {
  const imageTag = contentTag;

  const resetRespond = (argv: string[]) => {
    if (argv.includes(kubectlImage) && argv.some((arg) => arg.startsWith('jsonpath='))) {
      return { stdout: `${apiImageRepository}:${imageTag}` };
    }
    if (argv.includes(helmImage) && argv.includes('list')) {
      return {
        stdout: JSON.stringify([
          { name: 'malm', namespace: 'malm', revision: '3', status: 'deployed' },
        ]),
      };
    }
    if (argv.includes(kubectlImage) && argv.includes('get') && argv.includes('pvc')) {
      return {
        stdout: [
          'persistentvolumeclaim/malm-postgresql',
          'persistentvolumeclaim/malm-redis',
          'persistentvolumeclaim/malm-object-store',
          '',
        ].join('\n'),
      };
    }
    if (argv.includes(kubectlImage)) {
      if (argv.includes('get') && argv.includes('namespace')) {
        return { stdout: '' };
      }
      // Reset removes the namespace, so no connection keys Secret survives it.
      if (argv.includes('get') && argv.includes('secret')) {
        return { stdout: '' };
      }
      return { stdout: `${adminLine}\n` };
    }
    return runningServer(argv);
  };

  const adminCommand = (admin: {
    email: string;
    name: string;
    org: string;
    slug?: string;
  }): string[] => [
    ...kubectlBase(),
    'exec',
    'deploy/malm-api',
    '--',
    'node',
    'dist/auth/built-in/admin.js',
    'create-admin',
    '--email',
    admin.email,
    '--name',
    admin.name,
    '--org',
    admin.org,
    ...(admin.slug ? ['--slug', admin.slug] : []),
  ];

  test('names the data the reset destroys in its confirmation prompt', () => {
    for (const destroyed of [
      'database',
      'accounts',
      'organizations',
      'evaluations',
      'Redis',
      'object storage',
      'controller state',
      'credentials',
    ]) {
      expect(resetConfirmationMessage).toContain(destroyed);
    }
  });

  test('checks the cluster and release before asking for confirmation', async () => {
    await seedState();
    const { calls, run } = runner(resetRespond);
    const confirm = vi.fn(() => Promise.resolve(true));
    await expect(serverReset({}, { run, stdinIsTty: false, confirm })).rejects.toMatchObject({
      code: 'RESET_CONFIRMATION_REQUIRED',
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(calls.some((argv) => argv.includes('uninstall'))).toBe(false);
    expect(calls.some((argv) => argv.includes('delete'))).toBe(false);
    expect(calls.some((argv) => argv.includes(helmImage) && argv.includes('list'))).toBe(true);
  });

  test('an interactive no leaves the server untouched', async () => {
    await seedState();
    const { calls, run } = runner(resetRespond);
    const confirm = vi.fn(() => Promise.resolve(false));
    await expect(serverReset({}, { run, stdinIsTty: true, confirm })).rejects.toMatchObject({
      code: 'RESET_CANCELLED',
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(calls.some((argv) => argv.includes('uninstall'))).toBe(false);
    expect(calls.some((argv) => argv.includes('delete'))).toBe(false);
  });

  test('does nothing without a server record', async () => {
    const { calls, run } = runner(resetRespond);
    await expect(serverReset({ yes: true }, { run })).rejects.toMatchObject({
      code: 'RESET_NOT_OWNED',
    });
    expect(calls).toStrictEqual([]);
  });

  test('refuses before confirming when no admin identity is recorded or given', async () => {
    await seedState(3100, 'ready', null);
    const { calls, run } = runner(resetRespond);
    const confirm = vi.fn(() => Promise.resolve(true));
    await expect(serverReset({}, { run, stdinIsTty: true, confirm })).rejects.toMatchObject({
      code: 'RESET_ADMIN_REQUIRED',
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(calls).toStrictEqual([]);
  });

  test('never resets a cluster this CLI did not create', async () => {
    await seedState();
    const { calls, run } = runner((argv) => {
      if (argv[0] === 'docker' && argv[1] === 'inspect') {
        return { stdout: argv[3]?.startsWith('{{.State.Status}}') ? 'running' : 'another-owner' };
      }
      return resetRespond(argv);
    });
    const confirm = vi.fn(() => Promise.resolve(true));
    await expect(serverReset({}, { run, stdinIsTty: true, confirm })).rejects.toMatchObject({
      code: 'RESET_NOT_OWNED',
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(calls.some((argv) => argv.includes('uninstall'))).toBe(false);
    expect(calls.some((argv) => argv.includes('delete'))).toBe(false);
  });

  test('refuses a pending release before deleting anything', async () => {
    await seedState();
    const { calls, run } = runner((argv) =>
      argv.includes(helmImage) && argv.includes('list')
        ? {
            stdout: JSON.stringify([
              { name: 'malm', namespace: 'malm', revision: '4', status: 'pending-upgrade' },
            ]),
          }
        : resetRespond(argv),
    );
    const confirm = vi.fn(() => Promise.resolve(true));
    await expect(serverReset({}, { run, stdinIsTty: true, confirm })).rejects.toMatchObject({
      code: 'RESET_RELEASE_PENDING',
      details: { release_status: 'pending-upgrade', revision: 4 },
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(calls.some((argv) => argv.includes('uninstall'))).toBe(false);
    expect(calls.some((argv) => argv.includes('delete'))).toBe(false);
  });

  test('refuses reset before deleting anything when the registry was replaced', async () => {
    await seedState();
    const record = await readFile(serverStatePath(), 'utf8');
    const { calls, run } = runner((argv) =>
      argv.at(-1) === 'k3d-malm-registry' && argv[3] === '{{.Id}}'
        ? { stdout: replacementRegistryId }
        : resetRespond(argv),
    );
    await expect(serverReset({ source, yes: true }, { run })).rejects.toMatchObject({
      code: 'REGISTRY_EXISTS',
    });
    expect(await readFile(serverStatePath(), 'utf8')).toBe(record);
    expect(calls).toStrictEqual([
      inspectContainer('k3d-malm-server-0'),
      inspectContainer('k3d-malm-server-0', '{{index .Config.Labels "malm.io/owner"}}'),
      [...helmBase(), 'list', '--namespace', 'malm', '--output', 'json', '--all'],
      inspectContainer('k3d-malm-registry', '{{.Id}}'),
    ]);
  });

  test('uninstalls, deletes exactly the chart data and kept credentials, then reinstalls', async () => {
    await seedState();
    await seedKubeconfig();
    const { calls, run } = runner(resetRespond);
    const result = await serverReset(
      {
        source,
        yes: true,
        adminEmail: 'admin@example.com',
        adminName: 'Ada Admin',
        adminOrg: 'Acme',
      },
      { run },
    );

    expect(calls).toStrictEqual([
      inspectContainer('k3d-malm-server-0'),
      inspectContainer('k3d-malm-server-0', '{{index .Config.Labels "malm.io/owner"}}'),
      [...helmBase(), 'list', '--namespace', 'malm', '--output', 'json', '--all'],
      inspectContainer('k3d-malm-registry', '{{.Id}}'),
      [...helmBase(), 'uninstall', 'malm', '--namespace', 'malm'],
      [
        ...kubectlBase(),
        'get',
        'pvc',
        '--selector',
        'app.kubernetes.io/instance=malm,app.kubernetes.io/name=malm',
        '--output',
        'name',
      ],
      [
        ...kubectlBase(),
        'delete',
        'pvc',
        '--ignore-not-found',
        'malm-postgresql',
        'malm-redis',
        'malm-object-store',
      ],
      [
        ...kubectlBase(),
        'delete',
        'secret',
        '--ignore-not-found',
        'malm-credentials',
        'malm-auth-credentials',
        'malm-controller-credentials',
      ],
      ['docker', 'info', '--format', '{{.MemTotal}}'],
      inspectContainer('k3d-malm-server-0'),
      inspectContainer('k3d-malm-server-0', '{{index .Config.Labels "malm.io/owner"}}'),
      ...nodeHealthChecks(),
      inspectContainer('k3d-malm-registry'),
      inspectContainer('k3d-malm-registry', '{{.Id}}'),
      k3dCommand(['image', 'import', contentImage, '--cluster', 'malm']),
      ...['k3d-malm-server-0', 'k3d-malm-agent-0', 'k3d-malm-agent-1'].map((node) => [
        'docker',
        'exec',
        node,
        'crictl',
        'images',
        '-o',
        'json',
      ]),
      [...kubectlBase(), 'get', 'namespace', 'malm', '--ignore-not-found', '--output', 'name'],
      [...kubectlBase(), 'create', 'namespace', 'malm'],
      [...kubectlStdinBase(), 'apply', '-f', '-'],
      [
        ...kubectlBase(),
        'get',
        'secret',
        connectionKeysSecretName,
        '--ignore-not-found',
        '--output',
        'json',
      ],
      [...kubectlStdinBase(), 'create', '-f', '-'],
      helmCommand(),
      adminCommand({ email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' }),
    ]);
    expect(calls.filter((argv) => argv.includes('delete'))).toHaveLength(2);
    expect(result).toStrictEqual({
      reset: true,
      cluster: 'malm',
      runtime: 'k3d',
      origin: 'http://127.0.0.1:3100',
      profile: 'local',
      admin: { email: 'admin@example.com', set_password_url: adminLink },
      sign_in_removed: false,
      warnings: [modelKeyMissingWarning],
      next: ['Open the set-password link once, then sign in with malm login.'],
    });
  });

  test('falls back to the Deployment image tag for a record from an older CLI', async () => {
    await seedState(
      3100,
      'ready',
      { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' },
      null,
    );
    await seedKubeconfig();
    const { calls, run } = runner(resetRespond);
    await serverReset({ source, yes: true }, { run });
    expect(calls.some((argv) => argv.some((argument) => argument.startsWith('jsonpath=')))).toBe(
      true,
    );
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      status: 'ready',
      image_tag: contentTag,
    });
  });

  test('reuses the identity recorded by up when reset has no admin flags', async () => {
    await seedState(3100, 'ready', {
      email: 'reuse@example.com',
      name: 'Rae User',
      org: 'Reuse Org',
      slug: 'reuse-org',
    });
    await seedKubeconfig();
    const { calls, run } = runner(resetRespond);
    const result = await serverReset({ source, yes: true }, { run });
    expect(calls.at(-1)).toStrictEqual(
      adminCommand({
        email: 'reuse@example.com',
        name: 'Rae User',
        org: 'Reuse Org',
        slug: 'reuse-org',
      }),
    );
    expect(result.admin?.email).toBe('reuse@example.com');
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      status: 'ready',
      admin: {
        email: 'reuse@example.com',
        name: 'Rae User',
        org: 'Reuse Org',
        slug: 'reuse-org',
      },
    });
  });

  test('explicit admin flags override the recorded identity', async () => {
    await seedState(3100, 'ready', {
      email: 'old@example.com',
      name: 'Old Admin',
      org: 'Old Org',
    });
    await seedKubeconfig();
    const { calls, run } = runner(resetRespond);
    await serverReset(
      {
        source,
        yes: true,
        adminEmail: 'admin@example.com',
        adminName: 'Ada Admin',
        adminOrg: 'Acme',
      },
      { run },
    );
    expect(calls.at(-1)).toStrictEqual(
      adminCommand({ email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' }),
    );
  });

  test('removes the stored local sign-in and never stores or logs the link', async () => {
    await seedState();
    await seedKubeconfig();
    boundary.remove.mockResolvedValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { run } = runner(resetRespond);
    const result = await serverReset({ source, yes: true }, { run });
    expect(boundary.remove).toHaveBeenCalledWith(
      profileEntryName('http://127.0.0.1:3100', 'local'),
    );
    expect(result.sign_in_removed).toBe(true);
    expect(result.next).toContain(
      'The stored local sign-in was removed; run malm login to sign in again.',
    );
    expect(JSON.stringify(result).split(adminLink)).toHaveLength(2);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    const stored = await readFile(serverStatePath(), 'utf8');
    expect(stored).toContain('admin@example.com');
    expect(stored).not.toContain(adminLink);
    expect(stored).not.toContain('private-fixture-token');
  });

  test('leaves an in-progress record when interrupted and resumes on rerun', async () => {
    await seedState();
    await seedKubeconfig();
    let failUninstall = true;
    const interrupted = runner((argv) => {
      if (argv.includes(helmImage) && argv.includes('uninstall') && failUninstall) {
        failUninstall = false;
        return { code: 1, stderr: 'uninstall interrupted' };
      }
      return resetRespond(argv);
    });
    await expect(
      serverReset({ source, yes: true }, { run: interrupted.run }),
    ).rejects.toMatchObject({ code: 'RESET_UNINSTALL_FAILED' });
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      status: 'in_progress',
      image_tag: contentTag,
      admin: { email: 'admin@example.com' },
    });

    const resumed = runner(resetRespond);
    const result = await serverReset({ source, yes: true }, { run: resumed.run });
    expect(result.reset).toBe(true);
    expect(resumed.calls.some((argv) => argv.includes('uninstall'))).toBe(true);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      status: 'ready',
      image_tag: contentTag,
    });
  });
});
