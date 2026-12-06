import {
  link,
  mkdir,
  mkdtemp,
  readFile as readFileFs,
  realpath as realpathFs,
  stat as statFs,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { executionControllerConfigSchema } from './config.schema.ts';
import {
  assertControllerDatabaseCa,
  assertControllerKubernetesAccess,
  controllerChildEnvironment,
  controllerChildKubeconfig,
  controllerInClusterCaPath,
  controllerInClusterTokenPath,
  controllerKubectl,
  controllerKubectlArgs,
  controllerKubernetesKubeconfig,
  kubernetesControl,
  writeControllerChildKubeconfig,
} from './control.ts';
import type { ControllerFileIdentity, ControllerFileSystem } from './control.ts';

type ExecFileCallback = (error: unknown, stdout: string, stderr: string) => void;
const childProcess = vi.hoisted(() => ({
  execFile:
    vi.fn<
      (
        file: string,
        args: string[],
        options: { env?: NodeJS.ProcessEnv },
        callback: ExecFileCallback,
      ) => { stdin: { on: () => void; end: () => void } }
    >(),
  spawn: vi.fn(),
}));
vi.mock('node:child_process', () => childProcess);

const common = {
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
  CONTROLLER_REGISTRY_ENDPOINT: 'https://malm-registry:5000',
  CONTROLLER_REGISTRY_CA_FILE: '/private/registry/ca.crt',
  CONTROLLER_REGISTRY_CERT_FILE: '/private/registry/tls.crt',
  CONTROLLER_REGISTRY_KEY_FILE: '/private/registry/tls.key',
  CONTROLLER_CHILD_HOME: '/private/home',
  CONTROLLER_ADMISSION_ENABLED: '0',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'test',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'fixture-access-key',
  S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
};
const production = {
  ...common,
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_DATABASE_URL:
    'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm?sslmode=verify-full&sslrootcert=/var/lib/malm-controller/postgres-ca.crt',
  CONTROLLER_NAMESPACE: 'malm-trials',
  CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
  CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
  CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
};
const rehearsal = {
  ...common,
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_REHEARSAL: '1',
  CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
  CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
  CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
};
const localInstall = {
  ...common,
  CONTROLLER_CHILD_TOKEN_FILE: '/var/run/secrets/malm-child/token',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_LOCAL_INSTALL: '1',
  CONTROLLER_NAMESPACE: 'malm-trials',
  CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
  CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
  CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
};
const clusterEnv = { KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '443' };
const hostConfig = executionControllerConfigSchema.parse(production);

type Sandbox = {
  root: string;
  serviceAccount: string;
  controllerToken: string;
  ca: string;
  childToken: string;
};

const createSandbox = async (): Promise<Sandbox> => {
  const root = await mkdtemp('/tmp/malm-k-');
  const serviceAccount = join(root, 'serviceaccount');
  await mkdir(serviceAccount, { recursive: true });
  const controllerToken = join(serviceAccount, 'token');
  await writeFile(controllerToken, 'controller-token', { mode: 0o600 });
  const ca = join(serviceAccount, 'ca.crt');
  await writeFile(ca, 'fixture-cluster-ca');
  const childDirectory = join(root, 'malm-child');
  await mkdir(childDirectory);
  const childToken = join(childDirectory, 'token');
  await writeFile(childToken, 'child-token', { mode: 0o444 });
  return { root, serviceAccount, controllerToken, ca, childToken };
};

const sandboxFiles = (
  sandbox: Sandbox,
  options: { controllerToken?: string; childTokenInfo?: Partial<ControllerFileIdentity> } = {},
): ControllerFileSystem => {
  const resolve = (path: string) =>
    path === controllerInClusterTokenPath
      ? (options.controllerToken ?? sandbox.controllerToken)
      : path;
  const statOf = async (path: string) => {
    const info = await statFs(resolve(path));
    return { dev: info.dev, gid: info.gid, ino: info.ino, mode: info.mode, uid: info.uid };
  };
  return {
    stat: async (path) => {
      const info = await statOf(path);
      return path === sandbox.childToken && options.childTokenInfo
        ? { ...info, ...options.childTokenInfo }
        : info;
    },
    realpath: (path) => realpathFs(resolve(path)),
    readFile: (path) => readFileFs(path === controllerInClusterCaPath ? sandbox.ca : path),
  };
};

const podConfig = (sandbox: Sandbox) =>
  executionControllerConfigSchema.parse({
    ...production,
    CONTROLLER_STATE_DIRECTORY: sandbox.root,
    CONTROLLER_CHILD_TOKEN_FILE: sandbox.childToken,
    CONTROLLER_CHILD_KUBECONFIG: undefined,
    CONTROLLER_KUBECONFIG: undefined,
  });

const identityFiles = (identity: ControllerFileIdentity): ControllerFileSystem => ({
  stat: () => Promise.resolve(identity),
  realpath: (path) => Promise.resolve(path),
  readFile: () => Promise.resolve(Buffer.alloc(0)),
});

const tokenIdentity = (
  overrides: Partial<ControllerFileIdentity> = {},
): ControllerFileIdentity => ({
  uid: 0,
  gid: 0,
  mode: 0o100400,
  dev: 1,
  ino: 1,
  ...overrides,
});

const recordExecFile = (stdout = '{}') => {
  childProcess.execFile.mockReset();
  childProcess.execFile.mockImplementation((_file, _args, _options, callback) => {
    callback(null, stdout, '');
    return { stdin: { on: () => undefined, end: () => undefined } };
  });
};

test('host mode keeps its kubeconfig files and kubectl argument', async () => {
  expect(controllerKubectlArgs(hostConfig)).toStrictEqual(['--kubeconfig', '/private/kubeconfig']);
  expect(controllerKubernetesKubeconfig(hostConfig)).toBe('/private/kubeconfig');
  expect(controllerChildKubeconfig(hostConfig)).toBe('/private/child-kubeconfig');
  await expect(writeControllerChildKubeconfig(hostConfig)).resolves.toBe(
    '/private/child-kubeconfig',
  );
  await expect(assertControllerKubernetesAccess(hostConfig, {})).resolves.toBeUndefined();
});

test('pod mode omits the kubeconfig argument and addresses the API in cluster', async () => {
  const sandbox = await createSandbox();
  const config = podConfig(sandbox);
  expect(controllerKubectlArgs(config)).toStrictEqual([]);
  expect(controllerKubernetesKubeconfig(config)).toBe(controllerInClusterTokenPath);
});

test('host children keep the exact origin/main environment', () => {
  expect(controllerChildEnvironment(hostConfig, clusterEnv)).toStrictEqual({
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/root',
  });
});

test('pod children receive the cluster endpoints', async () => {
  const config = podConfig(await createSandbox());
  expect(controllerChildEnvironment(config, clusterEnv)).toStrictEqual({
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/root',
    KUBERNETES_SERVICE_HOST: '10.0.0.1',
    KUBERNETES_SERVICE_PORT: '443',
  });
});

test('pod children omit endpoints that are not set', async () => {
  const config = podConfig(await createSandbox());
  expect(controllerChildEnvironment(config, {})).toStrictEqual({
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/root',
  });
});

test('host mode passes origin/main kubectl and Python argv and env', async () => {
  recordExecFile();
  const computeRequest = {
    protocol: 'controller_compute_v1' as const,
    operation: 'stop' as const,
    kubeconfig: '/private/kubeconfig',
    identity: {
      namespace: 'malm-trials',
      name: 'runtime-' + 'a'.repeat(32),
      uid: '70000000-0000-4000-8000-000000000001',
      disk_uid: '70000000-0000-4000-8000-000000000002',
      volume_uid: '70000000-0000-4000-8000-000000000003',
      volume_name: 'pvc-fixture',
      node_name: 'node-fixture',
      node_uid: '70000000-0000-4000-8000-000000000004',
    },
  };
  await controllerKubectl(hostConfig, ['-n', 'malm-trials', 'get', 'pods']);
  await kubernetesControl(hostConfig, computeRequest);
  expect(childProcess.execFile.mock.calls.map((call) => call.slice(0, 3))).toStrictEqual([
    [
      '/usr/local/bin/kubectl',
      ['--kubeconfig', '/private/kubeconfig', '-n', 'malm-trials', 'get', 'pods'],
      {
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' },
        timeout: 30000,
        maxBuffer: 1024 ** 2,
      },
    ],
    [
      '/usr/bin/python3',
      ['/opt/malm/evals/dist/eval-runtime/execution/kubernetes/kubernetes-control.py'],
      {
        env: {
          PATH: '/usr/local/bin:/usr/bin:/bin',
          HOME: '/root',
          PYTHONDONTWRITEBYTECODE: '1',
        },
        maxBuffer: 1024 ** 2,
        timeout: 120000,
      },
    ],
  ]);
});

test.each([
  ['production', production, undefined],
  ['rehearsal', rehearsal, undefined],
  ['local', localInstall, '1'],
])(
  '%s controller passes its trusted local Harbor scheduling setting',
  async (_, mode, expected) => {
    recordExecFile();
    const config = executionControllerConfigSchema.parse(mode);
    const id = '70000000-0000-4000-8000-000000000001';
    await kubernetesControl(config, {
      protocol: 'controller_kubernetes_v1',
      operation: 'plan',
      directory: '/private/control',
      context_id: id,
      intent_id: id,
      environment: {
        kubeconfig: controllerKubernetesKubeconfig(config),
        namespace: 'malm-trials',
        image: 'registry.example/malm@sha256:' + 'a'.repeat(64),
        apparmor: 'required',
      },
      scope: {
        org_id: id,
        execution_id: id,
        trial_id: 'scenario-0-coding-agent-0-repeat-0',
        request_id: id,
        controller_id: id,
        controller_epoch: 1,
        attempt: 1,
      },
    });
    expect(childProcess.execFile.mock.calls[0]?.[2].env?.['CONTROLLER_LOCAL_INSTALL']).toBe(
      expected,
    );
  },
);

test('pod mode generates the child kubeconfig with the embedded cluster CA', async () => {
  const sandbox = await createSandbox();
  const config = podConfig(sandbox);
  const owners: [string, number, number][] = [];
  const path = await writeControllerChildKubeconfig(
    config,
    clusterEnv,
    (owner, uid, gid) => {
      owners.push([owner, uid, gid]);
      return Promise.resolve();
    },
    sandboxFiles(sandbox),
  );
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
  const path = await writeControllerChildKubeconfig(
    config,
    { KUBERNETES_SERVICE_HOST: 'fd00::1', KUBERNETES_SERVICE_PORT: '6443' },
    () => Promise.resolve(),
    sandboxFiles(sandbox),
  );
  expect(await readFileFs(path, 'utf8')).toContain('    server: "https://[fd00::1]:6443"');
});

test('pod mode refuses to start without the in-cluster environment', async () => {
  const config = podConfig(await createSandbox());
  await expect(assertControllerKubernetesAccess(config, {})).rejects.toMatchObject({
    code: 'CONTROLLER_KUBERNETES_ENVIRONMENT_MISSING',
  });
});

test('pod mode refuses a missing controller ServiceAccount token', async () => {
  const config = podConfig(await createSandbox());
  await expect(
    assertControllerKubernetesAccess(config, clusterEnv, '/missing/serviceaccount/token', {
      ...identityFiles(tokenIdentity()),
      stat: () => Promise.reject(new Error('ENOENT')),
      realpath: () => Promise.reject(new Error('ENOENT')),
    }),
  ).rejects.toMatchObject({ code: 'CONTROLLER_SERVICE_ACCOUNT_TOKEN_UNAVAILABLE' });
});

test('pod mode refuses a controller token readable by group or others', async () => {
  const config = podConfig(await createSandbox());
  for (const mode of [0o100440, 0o100404]) {
    await expect(
      assertControllerKubernetesAccess(config, clusterEnv, controllerInClusterTokenPath, {
        ...identityFiles(tokenIdentity({ mode })),
      }),
    ).rejects.toMatchObject({ code: 'CONTROLLER_SERVICE_ACCOUNT_TOKEN_PERMISSIONS' });
  }
});

test('pod mode refuses a controller token owned by another user', async () => {
  const config = podConfig(await createSandbox());
  await expect(
    assertControllerKubernetesAccess(
      config,
      clusterEnv,
      controllerInClusterTokenPath,
      identityFiles(tokenIdentity({ uid: 1000 })),
    ),
  ).rejects.toMatchObject({ code: 'CONTROLLER_SERVICE_ACCOUNT_TOKEN_PERMISSIONS' });
});

test('pod mode accepts the root-owned 0400 controller token', async () => {
  const config = podConfig(await createSandbox());
  await expect(
    assertControllerKubernetesAccess(
      config,
      clusterEnv,
      controllerInClusterTokenPath,
      identityFiles(tokenIdentity()),
    ),
  ).resolves.toBeUndefined();
});

test('the child kubeconfig refuses a missing scoped token', async () => {
  const sandbox = await createSandbox();
  const config = {
    ...podConfig(sandbox),
    CONTROLLER_CHILD_TOKEN_FILE: join(sandbox.root, 'missing-token'),
  };
  await expect(
    writeControllerChildKubeconfig(config, clusterEnv, undefined, sandboxFiles(sandbox)),
  ).rejects.toMatchObject({ code: 'CONTROLLER_CHILD_TOKEN_UNAVAILABLE' });
});

test('the child kubeconfig refuses a token unreadable by uid-2000 children', async () => {
  const sandbox = await createSandbox();
  const config = podConfig(sandbox);
  await expect(
    writeControllerChildKubeconfig(
      config,
      clusterEnv,
      undefined,
      sandboxFiles(sandbox, {
        childTokenInfo: { uid: 0, gid: 0, mode: 0o100400 },
      }),
    ),
  ).rejects.toMatchObject({ code: 'CONTROLLER_CHILD_TOKEN_PERMISSIONS' });
});

test('the child kubeconfig refuses a token writable by others', async () => {
  const sandbox = await createSandbox();
  const config = podConfig(sandbox);
  await expect(
    writeControllerChildKubeconfig(
      config,
      clusterEnv,
      undefined,
      sandboxFiles(sandbox, {
        childTokenInfo: { uid: 0, gid: 2000, mode: 0o100442 },
      }),
    ),
  ).rejects.toMatchObject({ code: 'CONTROLLER_CHILD_TOKEN_PERMISSIONS' });
});

test('the child kubeconfig accepts a group-readable token for gid 2000', async () => {
  const sandbox = await createSandbox();
  const config = podConfig(sandbox);
  await expect(
    writeControllerChildKubeconfig(
      config,
      clusterEnv,
      () => Promise.resolve(),
      sandboxFiles(sandbox, {
        childTokenInfo: { uid: 0, gid: 2000, mode: 0o100440 },
      }),
    ),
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
    writeControllerChildKubeconfig(
      config,
      clusterEnv,
      () => Promise.resolve(),
      sandboxFiles(sandbox, controllerToken === undefined ? {} : { controllerToken }),
    ),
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
  await expect(writeControllerChildKubeconfig(config, {})).rejects.toMatchObject({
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
