import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathExists } from '../../apps/cli/src/files.ts';
import { describe, expect, test, vi } from 'vitest';
import {
  modelKeyMissingWarning,
  registryPort,
  serverUp,
} from '../../apps/cli/src/server/lifecycle.ts';
import { connectionKeysSecretName } from '../../apps/cli/src/server/connection-keys.ts';
import { serverStateSchema } from '../../apps/cli/src/server/server.schema.ts';
import {
  apiBuildImage,
  computeBuildImage,
  computeImageRepository,
  controllerBuildImage,
  controllerImageRepository,
  helmImage,
  k3dImage,
  kubectlImage,
  preparationBuilderBuildImage,
  preparationBuilderRepository,
  pushToolImage,
} from '../../apps/cli/src/server/images.ts';
import {
  serverDirectory,
  serverKubeconfigPath,
  serverStatePath,
  writeServerState,
} from '../../apps/cli/src/server/state.ts';
import { localRegistryAddress } from '../../apps/cli/src/server/pki.ts';

import {
  useServerEnvironment,
  home,
  adminLink,
  adminLine,
  registryId,
  replacementRegistryId,
  registrySnapshotFormat,
  imageId,
  contentTag,
  contentImage,
  controllerContentTag,
  controllerContentImage,
  computeContentTag,
  computeContentImage,
  runtimeSha256,
  builderContentTag,
  builderContentImage,
  controllerDigest,
  builderDigest,
  controllerDigestReference,
  computeDigestReference,
  builderDigestReference,
  response,
  mockControllerArtifact,
  runner,
  inspectContainer,
  nodeHealthChecks,
  absentContainer,
  defaultRespond,
  runningServer,
  source,
  seedState,
  k3dCommand,
  pkiPaths,
  registryCreate,
  clusterCreate,
  controllerBuildCommand,
  computeBuildCommand,
  imageArchive,
  pushCommand,
  helmCommand,
  kubectlBase,
  kubectlStdinBase,
  kubectlCommand,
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

describe('server preflight', () => {
  test('reports a missing source checkout without running a process', async () => {
    const { calls, run } = runner();
    await expect(serverUp({ source: join(home, 'missing') }, { run })).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
    });
    expect(calls).toStrictEqual([]);
  });

  test('reports Docker when the daemon cannot be reached', async () => {
    const run = () => Promise.reject(new Error('spawn docker ENOENT'));
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'DOCKER_UNAVAILABLE',
    });
  });

  test('reports Docker when docker info fails', async () => {
    const { run } = runner((argv) =>
      argv.includes('info') ? { code: 1, stderr: 'Cannot connect' } : {},
    );
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'DOCKER_UNAVAILABLE',
    });
  });

  test('reports low Docker memory with the documented minimum', async () => {
    const { run } = runner((argv) =>
      argv.includes('info') ? { stdout: String(4 * 1024 ** 3) } : {},
    );
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'LOW_MEMORY',
      details: { available_bytes: 4 * 1024 ** 3, minimum_bytes: 6 * 1024 ** 3 },
    });
  });

  test('reports the API port in use before building', async () => {
    const { calls, run } = runner(defaultRespond);
    await expect(
      serverUp({ source }, { run, portInUse: (port) => Promise.resolve(port === 3100) }),
    ).rejects.toMatchObject({ code: 'PORT_IN_USE', details: { port: 3100, role: 'api' } });
    expect(calls.some((argv) => argv[0] === 'pnpm')).toBe(false);
  });

  test('reports the k3d API port in use', async () => {
    const { run } = runner(defaultRespond);
    await expect(
      serverUp({ source }, { run, portInUse: (port) => Promise.resolve(port === 6445) }),
    ).rejects.toMatchObject({ code: 'PORT_IN_USE', details: { port: 6445, role: 'k3d-api' } });
  });

  test('reports the registry port in use', async () => {
    const { run } = runner(defaultRespond);
    await expect(
      serverUp({ source }, { run, portInUse: (port) => Promise.resolve(port === registryPort) }),
    ).rejects.toMatchObject({
      code: 'PORT_IN_USE',
      details: { port: registryPort, role: 'registry' },
    });
  });

  test('never adopts an existing cluster without this CLI ownership label', async () => {
    const { calls, run } = runner((argv) =>
      argv[1] === 'inspect' && argv.at(-1) === 'k3d-malm-server-0'
        ? { stdout: argv[3]?.startsWith('{{.State.Status}}') ? 'running' : '<no value>' }
        : defaultRespond(argv),
    );
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'CLUSTER_EXISTS',
    });
    expect(calls.some((argv) => argv.includes('delete'))).toBe(false);
    expect(calls.some((argv) => argv.includes('create'))).toBe(false);
  });

  test('never adopts an existing registry this CLI did not create', async () => {
    const { calls, run } = runner((argv) =>
      argv[1] === 'inspect' && argv.at(-1) === 'k3d-malm-registry'
        ? { stdout: 'running' }
        : defaultRespond(argv),
    );
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'REGISTRY_EXISTS',
    });
    expect(calls.some((argv) => argv.includes('delete'))).toBe(false);
    expect(calls.some((argv) => argv.includes('create'))).toBe(false);
  });
});

describe('server up', () => {
  test('runs the documented sequence, writes the kubeconfig and records the local profile', async () => {
    const { calls, run } = runner(defaultRespond);
    const result = await serverUp(
      {
        source,
        adminEmail: 'admin@example.com',
        adminName: 'Ada Admin',
        adminOrg: 'Acme',
      },
      { run, platform: { platform: 'darwin' }, portInUse: () => Promise.resolve(false) },
    );

    const apiArtifacts =
      calls.find((argv) => argv[1]?.endsWith('/build-local-artifacts.sh'))?.at(-1) ?? '';
    const controllerArtifacts =
      calls.find((argv) => argv[1]?.endsWith('/build-controller-image.sh'))?.at(-1) ?? '';
    expect(apiArtifacts).toMatch(/malm-api-[^/]+\/artifacts$/u);
    expect(controllerArtifacts).toMatch(/\/server\/build-[^/]+$/u);

    expect(calls).toStrictEqual([
      ['docker', 'info', '--format', '{{.MemTotal}}'],
      inspectContainer('k3d-malm-server-0'),
      inspectContainer('k3d-malm-registry'),
      ['docker', 'info', '--format', '{{range .SecurityOptions}}{{println .}}{{end}}'],
      registryCreate(),
      inspectContainer('k3d-malm-registry', registrySnapshotFormat),
      clusterCreate(),
      k3dCommand(['kubeconfig', 'get', 'malm']),
      ['bash', join(source, 'apps/api/scripts/build-local-artifacts.sh'), 'api', apiArtifacts],
      [
        'docker',
        'build',
        '--file',
        join(source, 'apps/api/Dockerfile'),
        '--tag',
        apiBuildImage,
        join(apiArtifacts, 'api-artifact'),
      ],
      ['docker', 'image', 'inspect', '--format', '{{.Id}}', apiBuildImage],
      ['docker', 'tag', apiBuildImage, contentImage],
      controllerBuildCommand(controllerArtifacts),
      ['docker', 'image', 'inspect', '--format', '{{.Id}}', controllerBuildImage],
      ['docker', 'tag', controllerBuildImage, controllerContentImage],
      computeBuildCommand(controllerArtifacts),
      ['docker', 'image', 'inspect', '--format', '{{.Id}}', computeBuildImage],
      ['docker', 'tag', computeBuildImage, computeContentImage],
      [
        'bash',
        join(source, 'infra/kubernetes/preparation/build-preparation-builder.sh'),
        '--artifact-dir',
        controllerArtifacts,
        '--image',
        preparationBuilderBuildImage,
        '--repository',
        preparationBuilderRepository,
      ],
      ['docker', 'save', '--output', imageArchive('controller'), controllerContentImage],
      pushCommand(
        imageArchive('controller'),
        `${controllerImageRepository}:${controllerContentTag}`,
      ),
      ['docker', 'save', '--output', imageArchive('compute'), computeContentImage],
      pushCommand(imageArchive('compute'), `${computeImageRepository}:${computeContentTag}`),
      ['docker', 'save', '--output', imageArchive('builder'), builderContentImage],
      pushCommand(imageArchive('builder'), `${preparationBuilderRepository}:${builderContentTag}`),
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
      kubectlCommand(),
    ]);

    // The key is mounted, never passed or printed: no argument carries PEM
    // material, and the key path appears only as a read-only mount source.
    const paths = pkiPaths();
    for (const argv of calls) {
      expect(argv.join('\n')).not.toContain('BEGIN');
      for (const argument of argv.filter((value) => value.includes(paths.pushKey))) {
        expect(argument).toBe(`${paths.pushKey}:/etc/malm-push/client.key:ro`);
      }
    }
    // The controller stays off until the AppArmor fallback lands.
    for (const argv of calls.filter((call) => call.includes(helmImage))) {
      expect(argv.some((value) => value.startsWith('controller.'))).toBe(false);
    }

    const written = await readFile(serverKubeconfigPath(), 'utf8');
    expect(written).toContain('server: https://k3d-malm-server-0:6443');
    expect((await stat(serverKubeconfigPath())).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toStrictEqual({
      schema_version: 2,
      runtime: 'k3d',
      cluster: 'malm',
      registry: 'malm-registry',
      registry_created: true,
      registry_container_id: registryId,
      status: 'ready',
      port: 3100,
      origin: 'http://127.0.0.1:3100',
      profile: 'local',
      image_tag: contentTag,
      admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' },
      pki_created: true,
      registry_secrets_created: true,
      controller_images: {
        controller: controllerDigestReference,
        compute: computeDigestReference,
        builder: builderDigestReference,
        runtime_sha256: runtimeSha256,
      },
    });
    expect(result).toStrictEqual({
      cluster: 'malm',
      runtime: 'k3d',
      context: 'k3d-malm',
      origin: 'http://127.0.0.1:3100',
      port: 3100,
      profile: 'local',
      admin: { email: 'admin@example.com', set_password_url: adminLink },
      warnings: [modelKeyMissingWarning],
      next: ['Open the set-password link once, then sign in with malm login.'],
    });
  });

  test('a failed push refuses with a stable code and records no controller images', async () => {
    const body = 'QUJD'.repeat(16);
    const { run } = runner((argv, calls) =>
      argv.includes(pushToolImage) && (argv.at(-1) ?? '').includes(controllerImageRepository)
        ? {
            code: 1,
            stderr: `denied: unknown certificate authority\n-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`,
          }
        : defaultRespond(argv, calls),
    );
    const failure = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false) },
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'CONTROLLER_IMAGE_PUSH_FAILED',
      details: { stage: 'push' },
    });
    // A tool that echoes the mounted key back never reaches the error.
    expect(JSON.stringify(failure)).toContain('denied: unknown certificate authority');
    expect(JSON.stringify(failure)).toContain('[redacted]');
    expect(JSON.stringify(failure)).not.toContain('QUJD');
    const written: unknown = JSON.parse(await readFile(serverStatePath(), 'utf8'));
    expect(written).toMatchObject({ status: 'in_progress' });
    expect(written).not.toHaveProperty('controller_images');
    // The saved archives are gone, so a large failed push leaves nothing behind.
    expect(await pathExists(join(serverDirectory(), 'images'))).toBe(false);
  });

  test('the record accepts only local registry digest references for the controller images', async () => {
    await serverUp(
      { source },
      { run: runner(defaultRespond).run, portInUse: () => Promise.resolve(false) },
    );
    const recorded = serverStateSchema.parse(JSON.parse(await readFile(serverStatePath(), 'utf8')));
    const tampered = (images: Record<string, string>) =>
      serverStateSchema.safeParse({
        ...recorded,
        controller_images: { ...recorded.controller_images, ...images },
      }).success;
    expect(tampered({})).toBe(true);
    expect(tampered({ controller: `evil.example/malm/controller@${controllerDigest}` })).toBe(
      false,
    );
    expect(tampered({ compute: `${localRegistryAddress}/malm/eval/compute:latest` })).toBe(false);
    expect(
      tampered({ builder: `${localRegistryAddress}/${preparationBuilderRepository}:latest` }),
    ).toBe(false);
    expect(tampered({ builder: `evil.example/malm/preparation-builder@${builderDigest}` })).toBe(
      false,
    );
  });

  test('a push that prints anything besides the digest refuses at the digest stage', async () => {
    const { run } = runner((argv, calls) =>
      argv.includes(pushToolImage)
        ? {
            stdout: `Getting image source signatures\nCopying blob ${controllerDigest}\nWriting manifest to image destination\n${controllerDigest}`,
          }
        : defaultRespond(argv, calls),
    );
    const failure = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false) },
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'CONTROLLER_IMAGE_PUSH_FAILED',
      details: { stage: 'digest' },
    });
  });

  test('a rebuild whose push fails drops the digests a previous run recorded', async () => {
    await serverUp(
      { source },
      { run: runner(defaultRespond).run, portInUse: () => Promise.resolve(false) },
    );
    const { run } = runner((argv, calls) =>
      argv.includes(pushToolImage) ? { code: 1, stderr: 'denied' } : defaultRespond(argv, calls),
    );
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) }).catch(
      () => undefined,
    );
    const written: unknown = JSON.parse(await readFile(serverStatePath(), 'utf8'));
    expect(written).not.toHaveProperty('controller_images');
  });

  test('reports each phase in order in human mode', async () => {
    const progress: string[] = [];
    const { run } = runner(defaultRespond);
    await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), progress: (phase) => progress.push(phase) },
    );
    expect(progress).toStrictEqual([
      'preflight',
      'cluster',
      'build',
      'import',
      'install',
      'admin',
      'profile',
    ]);
  });

  test('keyless startup on an AppArmor host builds the AppArmor-ready node image but loads no profiles', async () => {
    await mkdir(join(source, 'infra/kubernetes/trials'), { recursive: true });
    await writeFile(
      join(source, 'infra/kubernetes/trials/local-k3s-apparmor.Dockerfile'),
      'ARG K3S_IMAGE\nFROM ${K3S_IMAGE}\n',
    );
    const { calls, run } = runner((argv, seen) =>
      argv.join(' ') === 'docker info --format {{range .SecurityOptions}}{{println .}}{{end}}'
        ? { stdout: 'name=apparmor\nname=seccomp,profile=builtin\n' }
        : defaultRespond(argv, seen),
    );
    await serverUp(
      { source },
      { run, platform: { platform: 'darwin' }, portInUse: () => Promise.resolve(false) },
    );
    // Nodes are fixed at creation, so the image is right from the first keyless `up` (FOUND-446).
    expect(calls.some((argv) => argv.includes('malm-local/k3s:apparmor'))).toBe(true);
    // Profiles are only needed once the trial controller exists, which needs a key.
    expect(calls.some((argv) => argv.some((arg) => arg.includes('apparmor_parser')))).toBe(false);
  });

  test('mounts a rootless DOCKER_HOST socket at the standard container path', async () => {
    vi.stubEnv('DOCKER_HOST', 'unix:///run/user/1000/docker.sock');
    const { calls, run } = runner(defaultRespond);
    await serverUp(
      { source },
      {
        run,
        platform: { platform: 'linux' },
        portInUse: () => Promise.resolve(false),
      },
    );
    const registryCreateCall = calls.find(
      (argv) => argv.includes(k3dImage) && argv.includes('registry') && argv.includes('create'),
    );
    expect(registryCreateCall).toStrictEqual(registryCreate('/run/user/1000/docker.sock'));
  });

  test('ignores DOCKER_HOST on macOS, where the socket lives inside the Docker VM', async () => {
    vi.stubEnv('DOCKER_HOST', 'unix:///Users/someone/.colima/default/docker.sock');
    const { calls, run } = runner(defaultRespond);
    await serverUp(
      { source },
      {
        run,
        platform: { platform: 'darwin' },
        portInUse: () => Promise.resolve(false),
      },
    );
    const created = calls.find(
      (argv) => argv.includes(k3dImage) && argv.includes('registry') && argv.includes('create'),
    );
    expect(created).toStrictEqual(registryCreate());
  });

  test('mounts the default socket when DOCKER_HOST is unset', async () => {
    const { calls, run } = runner(defaultRespond);
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    const created = calls.find(
      (argv) => argv.includes(k3dImage) && argv.includes('registry') && argv.includes('create'),
    );
    expect(created).toStrictEqual(registryCreate());
  });

  test('keeps the default socket mount when DOCKER_HOST is unset', async () => {
    const { calls, run } = runner(defaultRespond);
    await serverUp(
      { source },
      {
        run,
        platform: { platform: 'darwin' },
        portInUse: () => Promise.resolve(false),
      },
    );
    const created = calls.find(
      (argv) => argv.includes(k3dImage) && argv.includes('registry') && argv.includes('create'),
    );
    expect(created).toContain('/var/run/docker.sock:/var/run/docker.sock');
  });

  test('passes the kubeconfig and context to every Helm and kubectl call', async () => {
    const { calls, run } = runner(defaultRespond);
    await serverUp(
      {
        source,
        adminEmail: 'admin@example.com',
        adminName: 'Ada Admin',
        adminOrg: 'Acme',
      },
      { run, portInUse: () => Promise.resolve(false) },
    );
    const tools = calls.filter((argv) => argv.includes(helmImage) || argv.includes(kubectlImage));
    expect(tools).toHaveLength(7);
    for (const argv of tools) {
      expect(argv).toContain('--kubeconfig');
      expect(argv[argv.indexOf('--kubeconfig') + 1]).toBe('/kubeconfig');
      const contextFlag = argv.includes('--kube-context') ? '--kube-context' : '--context';
      expect(argv[argv.indexOf(contextFlag) + 1]).toBe('k3d-malm');
    }
    expect(tools.some((argv) => argv.includes('--kube-context'))).toBe(true);
    expect(tools.some((argv) => argv.includes('--context'))).toBe(true);
  });

  test('a re-run upgrades without recreating the cluster or registry', async () => {
    await seedState();
    const { calls, run } = runner(runningServer);
    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(true) });
    expect(result.port).toBe(3100);
    expect(calls.some((argv) => argv.includes('create'))).toBe(false);
    expect(calls.some((argv) => argv.includes('image') && argv.includes('import'))).toBe(true);
    expect(calls.at(-1)).toStrictEqual(helmCommand());
  });

  test.each([true, false])(
    'refuses registry reuse with recorded ID present = %s',
    async (recorded) => {
      await seedState();
      const state = serverStateSchema.parse(JSON.parse(await readFile(serverStatePath(), 'utf8')));
      if (!recorded) {
        delete state.registry_container_id;
        await writeServerState(state);
      }
      const record = await readFile(serverStatePath(), 'utf8');
      const { calls, run } = runner((argv) =>
        argv.at(-1) === 'k3d-malm-registry' && argv[3] === '{{.Id}}'
          ? { stdout: recorded ? replacementRegistryId : registryId }
          : runningServer(argv),
      );

      await expect(serverUp({ source }, { run })).rejects.toMatchObject({
        code: 'REGISTRY_EXISTS',
      });
      expect(await readFile(serverStatePath(), 'utf8')).toBe(record);
      expect(calls).toStrictEqual([
        ['docker', 'info', '--format', '{{.MemTotal}}'],
        inspectContainer('k3d-malm-server-0'),
        inspectContainer('k3d-malm-server-0', '{{index .Config.Labels "malm.io/owner"}}'),
        ...nodeHealthChecks(),
        inspectContainer('k3d-malm-registry'),
        inspectContainer('k3d-malm-registry', '{{.Id}}'),
      ]);
    },
  );

  const healthFormat =
    '{{.State.Status}} {{.State.Restarting}} {{.RestartCount}} {{index .Config.Labels "k3d.node.staticIP"}}';
  const nodeIpFatal =
    'time="2026-12-08T03:10:00Z" level=fatal msg="Failed to start networking: unable to initialize network policy controller: error getting node subnet: failed to find interface with specified node ip"';
  const waitHint = (node: string) =>
    `Wait a minute and run malm server up again; a node often recovers by itself after a restart. If it keeps failing, read docker logs ${node} for the cause.`;
  const unhealthy = (node: string, health: string | string[]) => {
    const states = [health].flat();
    let reads = 0;
    return runner((argv) => {
      if (argv.at(-1) === node && argv[3] === healthFormat) {
        const stdout = states[Math.min(reads, states.length - 1)] ?? '';
        reads += 1;
        return { stdout };
      }
      return argv[1] === 'logs'
        ? { stdout: '', stderr: 'level=info msg="Starting k3s"\n' + nodeIpFatal + '\n' }
        : runningServer(argv);
    });
  };

  test('a node that healed itself after restarts passes once its count holds', async () => {
    await seedState();
    const { calls, run } = unhealthy('k3d-malm-agent-0', 'running false 7 ');
    const sleep = vi.fn(() => Promise.resolve());
    await serverUp({ source }, { run, sleep, portInUse: () => Promise.resolve(true) });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(calls.some((argv) => argv[1] === 'logs')).toBe(false);
  });

  test('a node still restarting after the wait fails with its fatal line', async () => {
    await seedState();
    const { run } = unhealthy('k3d-malm-agent-0', [
      'restarting true 7 ',
      'running false 8 ',
      'restarting true 9 ',
    ]);
    const sleep = vi.fn(() => Promise.resolve());
    await expect(serverUp({ source }, { run, sleep })).rejects.toMatchObject({
      code: 'CLUSTER_NODE_UNHEALTHY',
      message: `The local cluster node k3d-malm-agent-0 is not healthy after 90 seconds (state restarting, restarting). Its last fatal log line: ${nodeIpFatal}`,
      hint: waitHint('k3d-malm-agent-0'),
      details: {
        node: 'k3d-malm-agent-0',
        state: 'restarting',
        restarting: true,
        restart_count: 9,
        pinned: false,
      },
    });
    expect(sleep).toHaveBeenCalledTimes(18);
  });

  test.each([
    [
      'an unpinned server',
      'k3d-malm-server-0',
      'restarting true 42 <no value>',
      'The server node got a new Docker IP address after a restart, and this cluster was created by an older Malm without a fixed one, so it cannot start again. Back up anything you need, then run malm server down and malm server up. down deletes the local server data; clusters created by this version keep their address.',
    ],
    [
      'a pinned server',
      'k3d-malm-server-0',
      'restarting true 42 172.18.0.4',
      waitHint('k3d-malm-server-0'),
    ],
    ['an agent', 'k3d-malm-agent-1', 'exited false 3 ', waitHint('k3d-malm-agent-1')],
  ])('names the recovery for %s', async (_name, node, health, hint) => {
    await seedState();
    const { run } = unhealthy(node, health);
    await expect(
      serverUp({ source }, { run, sleep: () => Promise.resolve() }),
    ).rejects.toMatchObject({ code: 'CLUSTER_NODE_UNHEALTHY', hint });
  });

  test('a different explicit port on an existing cluster needs a rebuild', async () => {
    await seedState(3200);
    const { calls, run } = runner(runningServer);
    await expect(
      serverUp({ source, port: 3100, portExplicit: true }, { run }),
    ).rejects.toMatchObject({
      code: 'PORT_MISMATCH',
      details: { current_port: 3200, requested_port: 3100 },
    });
    expect(calls.some((argv) => argv[0] === 'pnpm')).toBe(false);
  });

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

  test('passes a different content tag when the build output changes', async () => {
    const ids = [`sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`];
    let apiBuilds = 0;
    let cluster = false;
    let registry = false;
    const calls: string[][] = [];
    const run = async (argv: string[]) => {
      calls.push(argv);
      if (argv[0] === 'docker' && argv[1] === 'build' && argv.includes(apiBuildImage)) {
        apiBuilds += 1;
        return Promise.resolve(response({}));
      }
      if (argv[0] === 'docker' && argv[1] === 'image' && argv[2] === 'inspect') {
        if (argv.at(-1) === apiBuildImage) {
          return Promise.resolve(response({ stdout: `${ids[apiBuilds - 1] ?? imageId}\n` }));
        }
        return Promise.resolve(response(defaultRespond(argv)));
      }
      if (argv[0] === 'docker' && argv[1] === 'inspect') {
        const name = argv.at(-1);
        if (name === 'k3d-malm-server-0') {
          return Promise.resolve(
            response(
              argv[3]?.startsWith('{{.State.Status}}')
                ? cluster
                  ? { stdout: 'running' }
                  : absentContainer(argv)
                : { stdout: cluster ? 'malm-cli' : '<no value>' },
            ),
          );
        }
        if (name === 'k3d-malm-registry' && argv[3] !== registrySnapshotFormat) {
          const stdout = argv[3] === '{{.Id}}' ? registryId : 'running';
          return Promise.resolve(response(registry ? { stdout } : absentContainer(argv)));
        }
      }
      if (argv.includes(k3dImage) && argv.includes('cluster') && argv.includes('create')) {
        cluster = true;
        return Promise.resolve(response({}));
      }
      if (argv.includes(k3dImage) && argv.includes('registry') && argv.includes('create')) {
        registry = true;
        return Promise.resolve(response({}));
      }
      const result = response(defaultRespond(argv, calls));
      await mockControllerArtifact(argv, result.code);
      return result;
    };
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    expect(apiBuilds).toBe(2);
    const tags = calls
      .filter((argv) => argv.includes(helmImage))
      .flatMap((argv) => argv.filter((argument) => argument.startsWith('image.tag=')));
    expect(tags).toStrictEqual([
      `image.tag=sha-${'a'.repeat(12)}`,
      `image.tag=sha-${'b'.repeat(12)}`,
    ]);
  });
});
