import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, test, vi } from 'vitest';
import { serverDown, serverUp } from '../../apps/cli/src/server/lifecycle.ts';
import {
  connectionKeyFileSchema,
  connectionKeysSecretManifestSchema,
} from '../../apps/cli/src/server/connection-keys.schema.ts';
import { connectionKeysSecretName } from '../../apps/cli/src/server/connection-keys.ts';
import { keyFileSchema } from '../../apps/api/src/connections/connections.schema.ts';
import { serverStateSchema } from '../../apps/cli/src/server/server.schema.ts';
import {
  helmImage,
  k3dImage,
  kubectlImage,
  pushToolImage,
} from '../../apps/cli/src/server/images.ts';
import { serverStatePath } from '../../apps/cli/src/server/state.ts';
import { serverPkiDirectory } from '../../apps/cli/src/server/pki.ts';
import { accountOptionArguments } from '../../apps/cli/src/api-client/account.ts';
import { resolveApiOrigin } from '../../apps/cli/src/api-client/origin.ts';
import { registryCreateBinds } from '../../apps/cli/src/server/registry.fixture.ts';

import {
  useServerEnvironment,
  registryId,
  replacementRegistryId,
  registrySnapshotFormat,
  runner,
  inspectContainer,
  registrySnapshot,
  defaultRespond,
  runningServer,
  source,
  contentImage,
  seedState,
  seedKubeconfig,
  k3dCommand,
  pkiPaths,
  registryCreate,
  clusterCreate,
  kubectlStdinBase,
  ownedNodeInspections,
  registryInspection,
  networkInspection,
  networkRemoval,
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

describe('k3d registry TLS and the child-pod pool', () => {
  test('does not record a same-name replacement after registry create', async () => {
    const interrupted = runner((argv) =>
      argv.includes(k3dImage) && argv.includes('registry') && argv.includes('create')
        ? { code: 1, stderr: 'registry create interrupted' }
        : defaultRespond(argv),
    );
    const dependencies = { portInUse: () => Promise.resolve(false) };
    await expect(
      serverUp({ source }, { ...dependencies, run: interrupted.run }),
    ).rejects.toMatchObject({
      code: 'REGISTRY_CREATE_FAILED',
    });

    const replacementBinds = registryCreateBinds(interrupted.calls);
    const { calls, run } = runner((argv) => {
      if (argv[3] === registrySnapshotFormat) {
        return registrySnapshot(replacementRegistryId, replacementBinds);
      }
      return defaultRespond(argv);
    });
    await expect(serverUp({ source }, { ...dependencies, run })).rejects.toMatchObject({
      code: 'REGISTRY_CREATE_FAILED',
    });
    const currentBinds = registryCreateBinds(calls);
    expect(currentBinds.slice(0, -1)).toStrictEqual(replacementBinds.slice(0, -1));
    expect(currentBinds.at(-1)).not.toBe(replacementBinds.at(-1));
    const state = serverStateSchema.parse(JSON.parse(await readFile(serverStatePath(), 'utf8')));
    expect(state.registry_container_id).toBeUndefined();
    expect(calls).toStrictEqual([
      ['docker', 'info', '--format', '{{.MemTotal}}'],
      inspectContainer('k3d-malm-server-0'),
      inspectContainer('k3d-malm-registry'),
      ['docker', 'info', '--format', '{{range .SecurityOptions}}{{println .}}{{end}}'],
      registryCreate(),
      inspectContainer('k3d-malm-registry', registrySnapshotFormat),
    ]);

    const replacement = runner((argv) => {
      if (argv[1] === 'inspect' && argv.at(-1) === 'k3d-malm-registry') {
        return { stdout: argv[3] === '{{.Id}}' ? replacementRegistryId : 'running' };
      }
      return defaultRespond(argv);
    });
    await expect(serverUp({ source }, { run: replacement.run })).rejects.toMatchObject({
      code: 'REGISTRY_EXISTS',
    });
    await expect(serverDown({ run: replacement.run })).resolves.toMatchObject({ removed: false });
    expect(replacement.calls).toStrictEqual([
      ['docker', 'info', '--format', '{{.MemTotal}}'],
      inspectContainer('k3d-malm-server-0'),
      inspectContainer('k3d-malm-registry'),
      inspectContainer('k3d-malm-registry', '{{.Id}}'),
      inspectContainer('k3d-malm-server-0'),
      inspectContainer('k3d-malm-agent-0'),
      inspectContainer('k3d-malm-agent-1'),
      inspectContainer('k3d-malm-registry', '{{.Id}}'),
      networkInspection,
    ]);
  });

  test('the registry mounts its config, the three server files and a non-secret marker', async () => {
    const { calls, run } = runner(defaultRespond);
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });

    const created = calls.find(
      (argv) => argv.includes(k3dImage) && argv.includes('registry') && argv.includes('create'),
    );
    expect(created).toStrictEqual(registryCreate());
    // Nothing else leaves the PKI directory for the registry: never the CA key,
    // the push identity, the pull identity, or PEM text on a command line.
    const argv = (created ?? []).join('\n');
    for (const forbidden of ['ca.key', 'push.key', 'push.crt', 'pull.key', 'BEGIN']) {
      expect(argv).not.toContain(forbidden);
    }
    const binds = registryCreateBinds(calls);
    expect(binds).toHaveLength(5);
    expect(binds.at(-1)?.split(':')[0]).toBe(pkiPaths().config);
  });

  test('cluster create reserves both PID pools and mounts pull trust on every node', async () => {
    const { calls, run } = runner(defaultRespond);
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });

    const created =
      calls.find(
        (argv) => argv.includes(k3dImage) && argv.includes('cluster') && argv.includes('create'),
      ) ?? [];
    expect(created).toStrictEqual(clusterCreate());
    expect(created[created.indexOf('--agents') + 1]).toBe('2');
    expect(created).toContain('malm.io/child-pids=192@agent:0');
    expect(created).toContain('--node-taint=malm.io/child-pids=192:NoSchedule@agent:0');
    expect(created).toContain('--kubelet-arg=pod-max-pids=192@agent:0');
    expect(created).toContain('malm.io/child-pids=128@agent:1');
    expect(created).toContain('--node-taint=malm.io/child-pids=128:NoSchedule@agent:1');
    expect(created).toContain('--kubelet-arg=pod-max-pids=128@agent:1');
    expect(created).toContain('/registries.yaml');
    expect(created.filter((argument) => argument.includes('/etc/malm-registry/'))).toHaveLength(3);
  });

  test('writes the registry config and the node pull config with private modes', async () => {
    const { run } = runner(defaultRespond);
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });

    expect((await stat(serverPkiDirectory())).mode & 0o777).toBe(0o700);
    for (const path of [pkiPaths().config, pkiPaths().registries]) {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }

    expect(parse(await readFile(pkiPaths().config, 'utf8'))).toStrictEqual({
      version: 0.1,
      storage: { filesystem: { rootdirectory: '/var/lib/registry' } },
      http: {
        addr: ':5000',
        tls: {
          certificate: '/certs/registry.crt',
          key: '/certs/registry.key',
          clientcas: ['/certs/ca.crt'],
        },
      },
    });
    expect(parse(await readFile(pkiPaths().registries, 'utf8'))).toStrictEqual({
      mirrors: {
        'k3d-malm-registry:5000': { endpoint: ['https://k3d-malm-registry:5000'] },
      },
      configs: {
        'k3d-malm-registry:5000': {
          tls: {
            ca_file: '/etc/malm-registry/ca.crt',
            cert_file: '/etc/malm-registry/pull.crt',
            key_file: '/etc/malm-registry/pull.key',
          },
        },
      },
    });
  });

  test('creates the PKI before the registry mounts it', async () => {
    let mounted = false;
    const { run } = runner((argv, calls) => {
      if (argv.includes(k3dImage) && argv.includes('registry') && argv.includes('create')) {
        mounted = existsSync(pkiPaths().certificate) && existsSync(pkiPaths().config);
      }
      return defaultRespond(argv, calls);
    });
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    expect(mounted).toBe(true);
  });
});

describe('server recovery', () => {
  test('an interruption after cluster create leaves an in-progress record that down removes', async () => {
    const { run } = runner((argv, calls) =>
      argv.includes(k3dImage) && argv.includes('import')
        ? { code: 1, stderr: 'import failed' }
        : defaultRespond(argv, calls),
    );
    await expect(
      serverUp({ source }, { run, portInUse: () => Promise.resolve(false) }),
    ).rejects.toMatchObject({
      code: 'IMAGE_IMPORT_FAILED',
      details: { stderr: 'import failed' },
    });
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      status: 'in_progress',
      registry_created: true,
      registry_container_id: registryId,
    });

    const cleanup = runner(runningServer);
    const result = await serverDown({ run: cleanup.run });
    expect(result).toStrictEqual({
      cluster: 'malm',
      removed: true,
      profile_removed: false,
      warnings: [],
    });
    expect(cleanup.calls).toStrictEqual([
      ...ownedNodeInspections,
      registryInspection,
      k3dCommand(['cluster', 'delete', 'malm']),
      ['docker', 'rm', '--force', '--volumes', registryId],
      networkInspection,
      networkRemoval,
    ]);
    await expect(stat(serverStatePath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('an import that exits 0 but leaves the image off every node fails after three attempts', async () => {
    const { calls, run } = runner((argv, history) =>
      argv[0] === 'docker' && argv[1] === 'exec' && argv[3] === 'crictl'
        ? { stdout: JSON.stringify({ images: [{ repoTags: ['docker.io/other/image:1'] }] }) }
        : defaultRespond(argv, history),
    );
    await expect(
      serverUp({ source }, { run, portInUse: () => Promise.resolve(false), importRetryDelayMs: 0 }),
    ).rejects.toMatchObject({
      code: 'IMAGE_IMPORT_INCOMPLETE',
      details: { nodes: 'k3d-malm-server-0,k3d-malm-agent-0,k3d-malm-agent-1' },
    });
    expect(calls.filter((argv) => argv.includes('import'))).toHaveLength(3);
  });

  test('a released image is pulled and tagged on every node, never saved or imported', async () => {
    const hex = (character: string) => character.repeat(64);
    const ghcr = (name: string, character: string) =>
      `ghcr.io/themalmicompany/malm-${name}@sha256:${hex(character)}`;
    const api = ghcr('api', '8');
    const images = {
      api,
      controller: ghcr('controller', '1'),
      compute: ghcr('compute', '2'),
      builder: ghcr('preparation-builder', '3'),
      runtime_images: [
        { kind: 'agent', reference: ghcr('runtime', '4'), digest: `sha256:${hex('4')}` },
        { kind: 'reviewer', reference: ghcr('runtime', '5'), digest: `sha256:${hex('5')}` },
      ],
      runtime_sha256: hex('6'),
      runtime_catalog_sha256: hex('7'),
    };
    const packageRoot = join(source, 'package');
    await mkdir(packageRoot);
    await writeFile(
      join(packageRoot, 'server-images.json'),
      JSON.stringify({
        schema_version: 1,
        version: '0.1.1',
        commit: 'a'.repeat(40),
        platforms: { 'linux/amd64': images, 'linux/arm64': images },
      }),
    );
    vi.stubGlobal('MALM_CLI_VERSION', '0.1.1');
    try {
      const { calls, run } = runner((argv, history) => {
        if (argv.join(' ') === 'docker info --format {{.OSType}}/{{.Architecture}}') {
          return { stdout: 'linux/aarch64\n' };
        }
        const origin = argv.find((argument) => argument.startsWith('docker://ghcr.io/'));
        if (argv.includes(pushToolImage) && origin !== undefined) {
          return { stdout: `${origin.slice(origin.indexOf('@') + 1)}\n` };
        }
        return defaultRespond(argv, history);
      });
      await serverUp(
        { source },
        { run, packageRoot, portInUse: () => Promise.resolve(false), importRetryDelayMs: 0 },
      );

      const nodes = ['k3d-malm-server-0', 'k3d-malm-agent-0', 'k3d-malm-agent-1'];
      for (const node of nodes) {
        const ctr = ['docker', 'exec', node, 'ctr', '-n', 'k8s.io', 'images'];
        expect(calls).toContainEqual([...ctr, 'pull', api]);
        expect(calls).toContainEqual([...ctr, 'tag', '--force', api, `docker.io/${contentImage}`]);
      }
      expect(calls.some((argv) => argv.includes('save') && argv.at(-1) === contentImage)).toBe(
        false,
      );
      expect(calls.some((argv) => argv.includes(k3dImage) && argv.includes('import'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('an image missing on one node after the first import is accepted once a retry loads it', async () => {
    let imports = 0;
    const { calls, run } = runner((argv, history) => {
      if (argv.includes(k3dImage) && argv.includes('import')) {
        imports += 1;
      }
      if (argv[0] === 'docker' && argv[1] === 'exec' && argv[3] === 'crictl') {
        return imports < 2 && argv[2] === 'k3d-malm-agent-0'
          ? { stdout: JSON.stringify({ images: null }) }
          : defaultRespond(argv, history);
      }
      return defaultRespond(argv, history);
    });
    await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), importRetryDelayMs: 0 },
    );
    expect(calls.filter((argv) => argv.includes('import'))).toHaveLength(2);
  });

  test('up resumes an in-progress record without recreating anything', async () => {
    const interrupted = runner((argv, calls) =>
      argv.includes(k3dImage) && argv.includes('import')
        ? { code: 1 }
        : defaultRespond(argv, calls),
    );
    await expect(
      serverUp({ source }, { run: interrupted.run, portInUse: () => Promise.resolve(false) }),
    ).rejects.toMatchObject({ code: 'IMAGE_IMPORT_FAILED' });
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      status: 'in_progress',
    });

    const resumed = runner(runningServer);
    const result = await serverUp(
      { source },
      { run: resumed.run, portInUse: () => Promise.resolve(false) },
    );
    expect(result.origin).toBe('http://127.0.0.1:3100');
    expect(resumed.calls.some((argv) => argv.includes('create'))).toBe(false);
    expect(resumed.calls.some((argv) => argv.includes('import'))).toBe(true);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      status: 'ready',
      registry_container_id: registryId,
    });
  });
});

describe('local origin resolution', () => {
  test('the recorded local server is the default origin with loopback allowed', async () => {
    await seedState();
    expect(await resolveApiOrigin({ allowLoopbackHttp: false })).toBe('http://127.0.0.1:3100');
    expect(await accountOptionArguments()).toStrictEqual([
      '--api-origin',
      'http://127.0.0.1:3100',
      '--profile',
      'default',
      '--allow-loopback-http',
    ]);
  });

  test('the explicit flag and the environment still win', async () => {
    await seedState();
    expect(
      await resolveApiOrigin({
        apiOrigin: 'https://explicit.invalid',
        allowLoopbackHttp: false,
      }),
    ).toBe('https://explicit.invalid');
    vi.stubEnv('MALM_API_ORIGIN', 'https://environment.invalid');
    expect(await resolveApiOrigin({ allowLoopbackHttp: false })).toBe(
      'https://environment.invalid',
    );
  });

  test('a missing state file means no origin; an invalid one is an error', async () => {
    await expect(resolveApiOrigin({ allowLoopbackHttp: false })).rejects.toMatchObject({
      code: 'ORIGIN_REQUIRED',
    });
    await mkdir(dirname(serverStatePath()), { recursive: true, mode: 0o700 });
    await writeFile(serverStatePath(), '{ not json', { mode: 0o600 });
    await expect(resolveApiOrigin({ allowLoopbackHttp: false })).rejects.toMatchObject({
      code: 'SERVER_STATE_INVALID',
    });
  });
});

describe('connection keys Secret', () => {
  const secretCreateCall = (calls: string[][]) =>
    calls.findIndex(
      (argv) =>
        argv.includes(kubectlImage) &&
        argv.includes('create') &&
        argv.includes('-f') &&
        argv.includes('-i'),
    );

  test('creates a key file the API accepts, through stdin and never an argument', async () => {
    const { calls, inputs, run } = runner(defaultRespond);
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });

    const index = secretCreateCall(calls);
    expect(calls[index]).toStrictEqual([...kubectlStdinBase(), 'create', '-f', '-']);
    const manifest = connectionKeysSecretManifestSchema.parse(JSON.parse(inputs[index] ?? ''));
    expect(manifest.metadata).toStrictEqual({
      name: connectionKeysSecretName,
      namespace: 'malm',
      labels: { 'malm.io/owner': 'malm-cli' },
    });
    expect(Object.keys(manifest.stringData)).toStrictEqual(['connection-keys.json']);
    // The file has exactly the shape the API parses, with a 32-byte key.
    const stored: unknown = JSON.parse(manifest.stringData['connection-keys.json'] ?? '');
    const keyFile = connectionKeyFileSchema.parse(stored);
    expect(keyFileSchema.parse(stored)).toStrictEqual(keyFile);
    expect(keyFile.keys[keyFile.active]).toMatch(/^[a-f0-9]{64}$/u);

    // The key stays out of every argument, the Helm values included.
    const key = keyFile.keys[keyFile.active] ?? '';
    for (const argv of calls) {
      expect(argv.join('\n')).not.toContain(key);
    }
    expect(calls.find((argv) => argv.includes(helmImage))).toContain(
      `connections.existingSecret=${connectionKeysSecretName}`,
    );
  });

  test('a re-run reuses the stored key file and never regenerates it', async () => {
    await seedState();
    await seedKubeconfig();
    const { calls, inputs, run } = runner(runningServer);
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(true) });

    expect(secretCreateCall(calls)).toBe(-1);
    // A new key would make every stored connection unreadable, so no manifest
    // written after the reuse carries a key file either.
    expect(inputs.some((input) => input?.includes('connection-keys.json'))).toBe(false);
    expect(calls.find((argv) => argv.includes(helmImage))).toContain(
      `connections.existingSecret=${connectionKeysSecretName}`,
    );
  });

  test('refuses a Secret whose file the API cannot read, without installing', async () => {
    await seedState();
    await seedKubeconfig();
    const broken = Buffer.from('{"active":"k1"}').toString('base64');
    const { calls, run } = runner((argv) =>
      argv.includes(kubectlImage) && argv.includes('get') && argv.includes('secret')
        ? { stdout: `${JSON.stringify({ data: { 'connection-keys.json': broken } })}\n` }
        : runningServer(argv),
    );
    const failure = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(true) },
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: 'CONNECTION_KEYS_INVALID',
      details: { secret: connectionKeysSecretName, file: 'connection-keys.json' },
    });
    // The refusal names the Secret, never its contents, and no install ran.
    expect(JSON.stringify(failure)).not.toContain(broken);
    expect(calls.some((argv) => argv.includes(helmImage))).toBe(false);
    expect(secretCreateCall(calls)).toBe(-1);
  });

  test('refuses a Secret that holds no key file at all', async () => {
    await seedState();
    await seedKubeconfig();
    const { calls, run } = runner((argv) =>
      argv.includes(kubectlImage) && argv.includes('get') && argv.includes('secret')
        ? { stdout: '{"data":{"other":"Zml4dHVyZQ=="}}\n' }
        : runningServer(argv),
    );
    await expect(
      serverUp({ source }, { run, portInUse: () => Promise.resolve(true) }),
    ).rejects.toMatchObject({ code: 'CONNECTION_KEYS_INVALID' });
    expect(calls.some((argv) => argv.includes(helmImage))).toBe(false);
  });
});
