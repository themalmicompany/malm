import {
  link,
  mkdir,
  symlink,
  writeFile,
  readFile as readFileFs,
  stat as statFs,
} from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { executionControllerConfigSchema } from './config.schema.ts';
import { controllerInClusterTokenPath } from './control.ts';
import {
  assertControllerDatabaseCa,
  assertControllerKubernetesAccess,
  writeControllerChildKubeconfig,
} from './control-access.ts';
import type { ControllerFileSystem } from './control-access.ts';
import {
  production,
  rehearsal,
  localInstall,
  clusterEnv,
  type Sandbox,
  createSandbox,
  sandboxFiles,
  podConfig,
  identityFiles,
  tokenIdentity,
} from './control.fixture.ts';

test('pod mode generates the child kubeconfig with the embedded cluster CA', async () => {
  const sandbox = await createSandbox();
  const config = podConfig(sandbox);
  const owners: [string, number, number][] = [];
  const path = await writeControllerChildKubeconfig(config, {
    env: clusterEnv,
    assignOwner: (owner, uid, gid) => {
      owners.push([owner, uid, gid]);
      return Promise.resolve();
    },
    files: sandboxFiles(sandbox),
  });
  expect(path).toBe(join(config.CONTROLLER_STATE_DIRECTORY, 'kubeconfig', 'child.kubeconfig'));
  expect(await readFileFs(path, 'utf8')).toStrictEqual(
    [
      'apiVersion: v1',
      'kind: Config',
      'clusters:',
      '- name: in-cluster',
      '  cluster:',
      '    certificate-authority-data: "Zml4dHVyZS1jbHVzdGVyLWNh"',
      '    server: "https://10.0.0.1:443"',
      'contexts:',
      '- name: malm-child',
      '  context:',
      '    cluster: in-cluster',
      '    user: malm-child',
      'current-context: malm-child',
      'users:',
      '- name: malm-child',
      '  user:',
      `    tokenFile: ${JSON.stringify(sandbox.childToken)}`,
      '',
    ].join('\n'),
  );
  expect((await statFs(path)).mode & 0o777).toBe(0o640);
  expect((await statFs(join(config.CONTROLLER_STATE_DIRECTORY, 'kubeconfig'))).mode & 0o777).toBe(
    0o750,
  );
  expect(owners).toStrictEqual([
    [join(config.CONTROLLER_STATE_DIRECTORY, 'kubeconfig'), 0, 2000],
    [path, 0, 2000],
  ]);
});

test('pod mode brackets an IPv6 API server address', async () => {
  const sandbox = await createSandbox();
  const config = podConfig(sandbox);
  const path = await writeControllerChildKubeconfig(config, {
    env: { KUBERNETES_SERVICE_HOST: 'fd00::1', KUBERNETES_SERVICE_PORT: '6443' },
    assignOwner: () => Promise.resolve(),
    files: sandboxFiles(sandbox),
  });
  expect(await readFileFs(path, 'utf8')).toContain('    server: "https://[fd00::1]:6443"');
});

test('pod mode refuses to start without the in-cluster environment', async () => {
  const config = podConfig(await createSandbox());
  await expect(assertControllerKubernetesAccess(config, { env: {} })).rejects.toMatchObject({
    code: 'CONTROLLER_KUBERNETES_ENVIRONMENT_MISSING',
  });
});

test('pod mode refuses a missing controller ServiceAccount token', async () => {
  const config = podConfig(await createSandbox());
  await expect(
    assertControllerKubernetesAccess(config, {
      env: clusterEnv,
      tokenPath: '/missing/serviceaccount/token',
      files: {
        ...identityFiles(tokenIdentity()),
        stat: () => Promise.reject(new Error('ENOENT')),
        realpath: () => Promise.reject(new Error('ENOENT')),
      },
    }),
  ).rejects.toMatchObject({ code: 'CONTROLLER_SERVICE_ACCOUNT_TOKEN_UNAVAILABLE' });
});

test('pod mode refuses a controller token readable by group or others', async () => {
  const config = podConfig(await createSandbox());
  for (const mode of [0o100440, 0o100404]) {
    await expect(
      assertControllerKubernetesAccess(config, {
        env: clusterEnv,
        tokenPath: controllerInClusterTokenPath,
        files: { ...identityFiles(tokenIdentity({ mode })) },
      }),
    ).rejects.toMatchObject({ code: 'CONTROLLER_SERVICE_ACCOUNT_TOKEN_PERMISSIONS' });
  }
});

test('pod mode refuses a controller token owned by another user', async () => {
  const config = podConfig(await createSandbox());
  await expect(
    assertControllerKubernetesAccess(config, {
      env: clusterEnv,
      tokenPath: controllerInClusterTokenPath,
      files: identityFiles(tokenIdentity({ uid: 1000 })),
    }),
  ).rejects.toMatchObject({ code: 'CONTROLLER_SERVICE_ACCOUNT_TOKEN_PERMISSIONS' });
});

test('pod mode accepts the root-owned 0400 controller token', async () => {
  const config = podConfig(await createSandbox());
  await expect(
    assertControllerKubernetesAccess(config, {
      env: clusterEnv,
      tokenPath: controllerInClusterTokenPath,
      files: identityFiles(tokenIdentity()),
    }),
  ).resolves.toBeUndefined();
});

test('the child kubeconfig refuses a missing scoped token', async () => {
  const sandbox = await createSandbox();
  const config = {
    ...podConfig(sandbox),
    CONTROLLER_CHILD_TOKEN_FILE: join(sandbox.root, 'missing-token'),
  };
  await expect(
    writeControllerChildKubeconfig(config, { env: clusterEnv, files: sandboxFiles(sandbox) }),
  ).rejects.toMatchObject({ code: 'CONTROLLER_CHILD_TOKEN_UNAVAILABLE' });
});

test('the child kubeconfig refuses a token unreadable by uid-2000 children', async () => {
  const sandbox = await createSandbox();
  const config = podConfig(sandbox);
  await expect(
    writeControllerChildKubeconfig(config, {
      env: clusterEnv,
      files: sandboxFiles(sandbox, {
        childTokenInfo: { uid: 0, gid: 0, mode: 0o100400 },
      }),
    }),
  ).rejects.toMatchObject({ code: 'CONTROLLER_CHILD_TOKEN_PERMISSIONS' });
});

test('the child kubeconfig refuses a token writable by others', async () => {
  const sandbox = await createSandbox();
  const config = podConfig(sandbox);
  await expect(
    writeControllerChildKubeconfig(config, {
      env: clusterEnv,
      files: sandboxFiles(sandbox, {
        childTokenInfo: { uid: 0, gid: 2000, mode: 0o100442 },
      }),
    }),
  ).rejects.toMatchObject({ code: 'CONTROLLER_CHILD_TOKEN_PERMISSIONS' });
});

test('the child kubeconfig accepts a group-readable token for gid 2000', async () => {
  const sandbox = await createSandbox();
  const config = podConfig(sandbox);
  await expect(
    writeControllerChildKubeconfig(config, {
      env: clusterEnv,
      assignOwner: () => Promise.resolve(),
      files: sandboxFiles(sandbox, {
        childTokenInfo: { uid: 0, gid: 2000, mode: 0o100440 },
      }),
    }),
  ).resolves.toBe(join(config.CONTROLLER_STATE_DIRECTORY, 'kubeconfig', 'child.kubeconfig'));
});

const sharedToken = async (
  childPath: (sandbox: Sandbox) => string,
  options: {
    controllerToken?: (sandbox: Sandbox) => string;
    prepare?: (sandbox: Sandbox) => Promise<void>;
  } = {},
) => {
  const sandbox = await createSandbox();
  await options.prepare?.(sandbox);
  const config = {
    ...podConfig(sandbox),
    CONTROLLER_CHILD_TOKEN_FILE: childPath(sandbox),
  };
  const controllerToken = options.controllerToken?.(sandbox);
  await expect(
    writeControllerChildKubeconfig(config, {
      env: clusterEnv,
      assignOwner: () => Promise.resolve(),
      files: sandboxFiles(sandbox, controllerToken === undefined ? {} : { controllerToken }),
    }),
  ).rejects.toMatchObject({ code: 'CONTROLLER_CHILD_TOKEN_SHARED' });
};

test('the child kubeconfig refuses a symlink to the controller token', async () => {
  expect.hasAssertions();
  await sharedToken((sandbox) => join(sandbox.root, 'child-link'), {
    prepare: async (sandbox) => {
      await symlink(sandbox.controllerToken, join(sandbox.root, 'child-link'));
    },
  });
});

test('the child kubeconfig refuses a ..data path to the controller token', async () => {
  expect.hasAssertions();
  await sharedToken((sandbox) => join(sandbox.root, 'data-serviceaccount', '..data', 'token'), {
    controllerToken: (sandbox) => join(sandbox.root, 'data-serviceaccount', 'token'),
    prepare: async (sandbox) => {
      const directory = join(sandbox.root, 'data-serviceaccount');
      await mkdir(join(directory, '..2026'), { recursive: true });
      await writeFile(join(directory, '..2026', 'token'), 'controller-token', {
        mode: 0o600,
      });
      await symlink('..2026', join(directory, '..data'));
      await symlink('..data/token', join(directory, 'token'));
    },
  });
});

test('the child kubeconfig refuses a doubled or parent-relative spelling', async () => {
  expect.hasAssertions();
  await sharedToken((sandbox) => sandbox.serviceAccount + '//token');
  await sharedToken((sandbox) => sandbox.serviceAccount + '/../serviceaccount/token');
});

test('the child kubeconfig refuses a hard link to the controller token', async () => {
  expect.hasAssertions();
  await sharedToken((sandbox) => join(sandbox.root, 'child-hardlink'), {
    prepare: async (sandbox) => {
      await link(sandbox.controllerToken, join(sandbox.root, 'child-hardlink'));
    },
  });
});

test('the child kubeconfig refuses the /run alias of /var/run', async () => {
  expect.hasAssertions();
  await sharedToken((sandbox) => join(sandbox.root, 'run', 'token'), {
    controllerToken: (sandbox) => join(sandbox.root, 'var', 'run', 'token'),
    prepare: async (sandbox) => {
      await mkdir(join(sandbox.root, 'var', 'run'), { recursive: true });
      await writeFile(join(sandbox.root, 'var', 'run', 'token'), 'controller-token', {
        mode: 0o600,
      });
      await symlink(join('var', 'run'), join(sandbox.root, 'run'));
    },
  });
});

test('the child kubeconfig needs the API host and port', async () => {
  const config = podConfig(await createSandbox());
  await expect(writeControllerChildKubeconfig(config, { env: {} })).rejects.toMatchObject({
    code: 'CONTROLLER_API_SERVER_ADDRESS',
  });
});

const databaseCaConfig = (path: string) =>
  executionControllerConfigSchema.parse({
    ...production,
    CONTROLLER_DATABASE_URL: production.CONTROLLER_DATABASE_URL.replace(
      '/var/lib/malm-controller/postgres-ca.crt',
      path,
    ),
    CONTROLLER_DATABASE_CA_PATH: path,
  });

test('database CA refuses well-known system trust bundles', async () => {
  const files = identityFiles(tokenIdentity());
  for (const path of [
    '/etc/ssl/certs/ca-certificates.crt',
    '/etc/ssl/certs/private-ca.pem',
    '/etc/pki/tls/certs/ca.pem',
  ]) {
    await expect(assertControllerDatabaseCa(databaseCaConfig(path), files)).rejects.toMatchObject({
      code: 'CONTROLLER_DATABASE_CA_SYSTEM_BUNDLE',
    });
  }
});

test('database CA refuses a mounted link into the system trust bundle', async () => {
  const files: ControllerFileSystem = {
    ...identityFiles(tokenIdentity()),
    realpath: () => Promise.resolve('/etc/ssl/certs/ca-certificates.crt'),
  };
  await expect(
    assertControllerDatabaseCa(databaseCaConfig('/etc/malm-database/ca.crt'), files),
  ).rejects.toMatchObject({ code: 'CONTROLLER_DATABASE_CA_SYSTEM_BUNDLE' });
});

test('database CA must be a root-owned file that group and others cannot write', async () => {
  const path = '/etc/malm-database/ca.crt';
  const config = databaseCaConfig(path);
  for (const identity of [
    tokenIdentity({ uid: 1000 }),
    tokenIdentity({ mode: 0o100664 }),
    tokenIdentity({ mode: 0o100646 }),
  ]) {
    await expect(assertControllerDatabaseCa(config, identityFiles(identity))).rejects.toMatchObject(
      { code: 'CONTROLLER_DATABASE_CA_PERMISSIONS' },
    );
  }
});

test('database CA refuses a missing file', async () => {
  const path = '/etc/malm-database/ca.crt';
  await expect(
    assertControllerDatabaseCa(databaseCaConfig(path), {
      stat: () => Promise.reject(new Error('ENOENT')),
      realpath: () => Promise.reject(new Error('ENOENT')),
    }),
  ).rejects.toMatchObject({ code: 'CONTROLLER_DATABASE_CA_UNAVAILABLE' });
});

test('database CA accepts the private root-owned certificate', async () => {
  const path = '/etc/malm-database/ca.crt';
  await expect(
    assertControllerDatabaseCa(databaseCaConfig(path), identityFiles(tokenIdentity())),
  ).resolves.toBeUndefined();
});

test('rehearsal keeps its database CA unchanged', async () => {
  const config = executionControllerConfigSchema.parse(rehearsal);
  await expect(
    assertControllerDatabaseCa(config, {
      stat: () => Promise.reject(new Error('stat must not run in rehearsal')),
      realpath: () => Promise.reject(new Error('realpath must not run in rehearsal')),
    }),
  ).resolves.toBeUndefined();
});

test('a local install skips the Cloud SQL database CA', async () => {
  const config = executionControllerConfigSchema.parse(localInstall);
  await expect(
    assertControllerDatabaseCa(config, {
      stat: () => Promise.reject(new Error('stat must not run in a local install')),
      realpath: () => Promise.reject(new Error('realpath must not run in a local install')),
    }),
  ).resolves.toBeUndefined();
});
