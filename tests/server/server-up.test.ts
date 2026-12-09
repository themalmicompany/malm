import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathExists } from '../../apps/cli/src/files.ts';
import { describe, expect, test, vi } from 'vitest';
import { serverUp } from '../../apps/cli/src/server/lifecycle.ts';
import { serverStatus } from '../../apps/cli/src/server/operations.ts';
import { readServerApiKey } from '../../apps/cli/src/server/api-key-file.ts';
import { fixtureAdminApiKey } from '../../apps/cli/src/server/registry.fixture.ts';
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
  kubectlEntrypoint,
  preparationBuilderBuildImage,
  preparationBuilderRepository,
  pushToolImage,
} from '../../apps/cli/src/server/images.ts';
import {
  serverDirectory,
  serverKubeconfigPath,
  serverStatePath,
} from '../../apps/cli/src/server/state.ts';
import { localRegistryAddress } from '../../apps/cli/src/server/pki.ts';

import {
  useServerEnvironment,
  registryId,
  registrySnapshotFormat,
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
  runner,
  inspectContainer,
  defaultRespond,
  kubectlGets,
  runningServer,
  source,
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
  generatedOrg,
  generatedSlug,
} from './server.fixture.ts';

useServerEnvironment();

const anyString: unknown = expect.any(String);

describe('server up', () => {
  test('runs the documented sequence, writes the kubeconfig and records the local profile', async () => {
    const { calls, run } = runner(defaultRespond);
    const result = await serverUp(
      { source },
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
      admin: {
        email: 'admin@malm.local',
        name: 'Malm Admin',
        org: generatedOrg,
        slug: generatedSlug,
      },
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
      admin: { email: 'admin@malm.local', password: anyString },
      warnings: [],
      next: [],
    });
  });

  test('ignores provider keys in the environment: no gateway, controller or run images, the API key saved, status names ai-providers add', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-environment');
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-environment');
    vi.stubEnv('DEEPSEEK_API_KEY', 'sk-deepseek-environment');
    const { calls, inputs, run } = runner(defaultRespond);

    const result = await serverUp(
      { source },
      { run, platform: { platform: 'darwin' }, portInUse: () => Promise.resolve(false) },
    );

    expect(result.warnings).toStrictEqual([]);
    const chartValues = calls.filter((argv) => argv.includes(helmImage)).flat();
    expect(
      chartValues.filter((value) => /^(?:controller|modelGateway)\./u.test(value)),
    ).toStrictEqual([]);
    expect(calls.some((argv) => argv[1]?.endsWith('/build-local-runtime.sh'))).toBe(false);
    expect(inputs.some((input) => input?.includes('gateway.json'))).toBe(false);
    expect(JSON.stringify([calls, inputs])).not.toContain('environment');
    expect(await readServerApiKey()).toBe(fixtureAdminApiKey);

    const status = await serverStatus({
      run: (argv) => {
        if (argv.includes(helmImage) && argv.includes('list')) {
          return Promise.resolve({
            code: 0,
            stderr: '',
            stdout: JSON.stringify([{ name: 'malm', revision: '1', status: 'deployed' }]),
          });
        }
        if (kubectlGets(argv, 'pods') || kubectlGets(argv, 'nodes')) {
          return Promise.resolve({ code: 0, stderr: '', stdout: '{"items":[]}' });
        }
        return Promise.resolve({ code: 0, stdout: '', stderr: '', ...runningServer(argv) });
      },
      probe: () => Promise.resolve(200),
    });
    expect(status.readiness?.trials_enabled).toStrictEqual({
      ready: false,
      reason: 'AI_PROVIDER_MISSING',
      next: ['malm', 'ai-providers', 'add', '<provider>'],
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

  const trials = 'infra/kubernetes/trials';
  /** A keyless `up` on an AppArmor host whose host-side parser run answers `parser`. */
  const upOnApparmorHost = async (parser: { code?: number; stderr?: string }) => {
    const defaultProfile = await readFile(
      new URL(`../../${trials}/cri-containerd.apparmor.d`, import.meta.url),
      'utf8',
    );
    await mkdir(join(source, trials), { recursive: true });
    await writeFile(
      join(source, trials, 'local-k3s-apparmor.Dockerfile'),
      'ARG K3S_IMAGE\nFROM ${K3S_IMAGE}\n',
    );
    await writeFile(join(source, trials, 'cri-containerd.apparmor.d'), defaultProfile);
    const { calls, inputs, run } = runner((argv, seen) => {
      if (
        argv.join(' ') === 'docker info --format {{range .SecurityOptions}}{{println .}}{{end}}'
      ) {
        return { stdout: 'name=apparmor\nname=seccomp,profile=builtin\n' };
      }
      return argv.includes('/sbin/apparmor_parser') ? parser : defaultRespond(argv, seen);
    });
    const failure = await serverUp(
      { source },
      { run, platform: { platform: 'darwin' }, portInUse: () => Promise.resolve(false) },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    const clusterCreate = calls.findIndex(
      (argv) => argv.includes('cluster') && argv.includes('create'),
    );
    return { calls, inputs, failure, clusterCreate, defaultProfile };
  };

  test("keyless startup on an AppArmor host loads containerd's default profile before the cluster starts", async () => {
    const { calls, inputs, failure, clusterCreate, defaultProfile } = await upOnApparmorHost({});
    expect(failure).toBeUndefined();
    // Nodes are fixed at creation, so the image is right from the first keyless `up` (FOUND-446).
    expect(calls[clusterCreate]).toContain('malm-local/k3s:apparmor');
    // The image's parser makes containerd confine every pod with this profile, and the
    // node's securityfs is read-only, so only this host-side load lets any pod start.
    const loads = calls.flatMap((argv, index) =>
      argv.includes('/sbin/apparmor_parser') ? [{ argv, input: inputs[index], index }] : [],
    );
    expect(loads.map(({ argv, input }) => ({ argv, input }))).toStrictEqual([
      {
        argv: [
          'docker',
          'run',
          '--rm',
          '-i',
          '--privileged',
          '--volume',
          '/sys/kernel/security:/sys/kernel/security',
          '--entrypoint',
          '/sbin/apparmor_parser',
          'malm-local/k3s:apparmor',
          '--skip-cache',
          '--replace',
        ],
        input: defaultProfile,
      },
    ]);
    expect(loads[0]?.index).toBeLessThan(clusterCreate);
  });

  test('keyless startup stops before creating the cluster when the kernel refuses that profile', async () => {
    const { failure, clusterCreate } = await upOnApparmorHost({
      code: 1,
      stderr: 'apparmor_parser: Access denied. You need policy admin privileges',
    });
    expect(failure).toMatchObject({
      code: 'CLUSTER_CREATE_FAILED',
      message:
        'Malm did not create the local cluster because its pods could not start: the Docker host kernel refused to load the cri-containerd.apparmor.d profile (apparmor_parser: Access denied. You need policy admin privileges).',
      hint: 'Check that the host allows loading AppArmor profiles from a privileged container (for example read sudo dmesg | grep -i apparmor), then run malm server up again.',
    });
    expect(clusterCreate).toBe(-1);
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
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    const tools = calls.filter(
      (argv) => argv.includes(helmImage) || argv.includes(kubectlEntrypoint),
    );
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
});
