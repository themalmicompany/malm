import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { k3dApiPort, registryPort, serverUp } from './lifecycle.ts';
import { registryPkiPaths } from './pki.ts';
import { k3dImage, k3sImage, preparationBuilderRepository, pushToolImage } from './images.ts';
import { nodeImageListing, registryCreateBinds } from './registry.fixture.ts';

const boundary = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: () => Promise.resolve([]),
}));

const memory = 8 * 1024 ** 3;
const registryId = 'c'.repeat(64);
const imageId = `sha256:${'a'.repeat(64)}`;
const pushDigest = `sha256:${'d'.repeat(64)}`;
const builderContentImage = `${preparationBuilderRepository}:sha-${'1'.repeat(12)}`;
const runtimeSha256 = 'f'.repeat(64);
const k3dKubeconfig = [
  'apiVersion: v1',
  'clusters:',
  '- cluster:',
  '    server: https://0.0.0.0:6445',
  '  name: k3d-malm',
  'contexts:',
  '- context:',
  '    cluster: k3d-malm',
  '    user: admin@k3d-malm',
  '  name: k3d-malm',
  'current-context: k3d-malm',
  'kind: Config',
  'users:',
  '- name: admin@k3d-malm',
  '  user: {}',
  '',
].join('\n');

const response = (value: { code?: number; stdout?: string; stderr?: string }) => ({
  code: value.code ?? 0,
  stdout: value.stdout ?? '',
  stderr: value.stderr ?? '',
});

const runner = (
  respond: (
    argv: string[],
    calls: string[][],
  ) => { code?: number; stdout?: string; stderr?: string } = () => ({}),
) => {
  const calls: string[][] = [];
  const run = async (argv: string[]) => {
    calls.push(argv);
    const result = response(respond(argv, calls));
    // Only the controller build writes the artifact; the builder build reads it.
    const artifactIndex = argv.indexOf('--artifact-dir');
    const artifactDir =
      argv[0] === 'bash' && argv[1]?.endsWith('/build-controller-image.sh') && artifactIndex !== -1
        ? argv[artifactIndex + 1]
        : undefined;
    if (artifactDir && result.code === 0) {
      await cp(join(source, '.local/eval-artifact'), join(artifactDir, '.local/eval-artifact'), {
        recursive: true,
      });
    }
    return result;
  };
  return { calls, run };
};

const defaultRespond = (argv: string[], calls: string[][]) => {
  const command = argv.join(' ');
  if (command === 'docker info --format {{.MemTotal}}') {
    return { stdout: `${String(memory)}\n` };
  }
  if (argv[0] === 'bash' && argv[1]?.endsWith('/build-preparation-builder.sh')) {
    return { stdout: `${builderContentImage}\n` };
  }
  if (argv[0] === 'docker' && argv[1] === 'image' && argv[2] === 'inspect') {
    return { stdout: `${imageId}\n` };
  }
  if (argv[0] === 'docker' && argv[1] === 'inspect') {
    return argv[3] === '{"id":{{json .Id}},"binds":{{json .HostConfig.Binds}}}'
      ? { stdout: JSON.stringify({ id: registryId, binds: registryCreateBinds(calls) }) }
      : { code: 1, stderr: `Error response from daemon: No such container: ${argv.at(-1) ?? ''}` };
  }
  const listing = nodeImageListing(argv);
  if (listing !== undefined) {
    return { stdout: listing };
  }
  if (argv.includes(k3dImage) && argv.includes('kubeconfig')) {
    return { stdout: k3dKubeconfig };
  }
  if (argv.includes(pushToolImage)) {
    return { stdout: `${pushDigest}\n` };
  }
  return {};
};

const k3dBase = (socket = '/var/run/docker.sock') => [
  'docker',
  'run',
  '--rm',
  '--volume',
  `${socket}:/var/run/docker.sock`,
  k3dImage,
];

let home: string;
let source: string;

const createSource = async (root: string): Promise<string> => {
  const directory = join(root, 'checkout');
  await mkdir(join(directory, 'charts/malm'), { recursive: true });
  await mkdir(join(directory, 'apps/api'), { recursive: true });
  await mkdir(join(directory, '.local/eval-artifact'), { recursive: true });
  await writeFile(join(directory, 'charts/malm/Chart.yaml'), 'apiVersion: v2\nname: malm\n');
  await writeFile(join(directory, 'apps/api/Dockerfile'), 'FROM scratch\n');
  await writeFile(
    join(directory, '.local/eval-artifact/build-manifest.sha256'),
    `${runtimeSha256}\n`,
  );
  return directory;
};

beforeEach(async () => {
  boundary.remove.mockReset();
  boundary.remove.mockResolvedValue(false);
  home = await mkdtemp(join(tmpdir(), 'malm-runtime-home-'));
  source = await createSource(home);
  vi.stubEnv('MALM_HOME', join(home, 'state'));
  vi.stubEnv('MALM_API_ORIGIN', undefined);
  vi.stubEnv('DOCKER_HOST', undefined);
  vi.stubEnv('KUBECONFIG', undefined);
  vi.stubEnv('ANTHROPIC_API_KEY', undefined);
  vi.stubEnv('OPENAI_API_KEY', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('runtime selection', () => {
  test('Docker defaults to k3d on macOS and Linux', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const { calls, run } = runner(defaultRespond);
      const result = await serverUp(
        { source },
        {
          run,
          platform: { platform },
          portInUse: () => Promise.resolve(false),
        },
      );
      expect(result.runtime).toBe('k3d');
      expect(calls.some((argv) => argv.includes(k3dImage) && argv.includes('cluster'))).toBe(true);
    }
  });

  test('Linux without Docker refuses with Docker, never another runtime', async () => {
    const { calls, run } = runner(() => ({ code: 1, stderr: 'Cannot connect' }));
    const failure = await serverUp({ source }, { run, platform: { platform: 'linux' } }).catch(
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ code: 'DOCKER_UNAVAILABLE' });
    expect(JSON.stringify(failure)).toContain('Install Docker');
    expect(JSON.stringify(failure)).not.toContain('Helm');
    expect(JSON.stringify(failure)).not.toContain('--runtime');
    expect(calls).toStrictEqual([['docker', 'info', '--format', '{{.MemTotal}}']]);
  });

  test.each(['k3s', 'existing', 'unknown'])(
    '--runtime %s cannot install and points to malm server up',
    async (runtime) => {
      const { calls, run } = runner(defaultRespond);
      const failure = await serverUp(
        { source, runtime },
        {
          run,
          platform: { platform: 'linux' },
          portInUse: () => Promise.resolve(false),
        },
      ).catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: 'RUNTIME_UNSUPPORTED' });
      expect(failure).toHaveProperty(
        'hint',
        'Run `malm server up` without --runtime; it installs the local server on Docker with k3d.',
      );
      expect(calls).toStrictEqual([]);
    },
  );
});

describe('k3d on Linux', () => {
  test('mounts the Docker socket from DOCKER_HOST at the standard path', async () => {
    vi.stubEnv('DOCKER_HOST', 'unix:///run/user/1000/docker.sock');
    const socket = '/run/user/1000/docker.sock';
    const { calls, run } = runner(defaultRespond);
    await serverUp(
      { source, runtime: 'k3d' },
      {
        run,
        platform: { platform: 'linux' },
        portInUse: () => Promise.resolve(false),
      },
    );
    const paths = registryPkiPaths();
    const marker = registryCreateBinds(calls).at(-1);
    expect(marker).toMatch(/:\/malm-registry-create-[\da-f-]{36}:ro$/u);
    expect(marker?.startsWith(`${paths.config}:`)).toBe(true);
    expect(calls).toContainEqual([
      ...k3dBase(socket),
      'registry',
      'create',
      'malm-registry',
      '--port',
      `127.0.0.1:${String(registryPort)}`,
      '--volume',
      `${paths.config}:/etc/docker/registry/config.yml:ro`,
      '--volume',
      `${paths.ca}:/certs/ca.crt:ro`,
      '--volume',
      `${paths.certificate}:/certs/registry.crt:ro`,
      '--volume',
      `${paths.key}:/certs/registry.key:ro`,
      '--volume',
      marker,
    ]);
    expect(calls.some((argv) => argv.includes('cluster') && argv.includes(k3sImage))).toBe(true);
    expect(calls.some((argv) => argv.includes(`127.0.0.1:${String(k3dApiPort)}`))).toBe(true);
  });

  test('the low-memory hint is host memory, not Docker Desktop settings', async () => {
    const { run } = runner((argv) =>
      argv.includes('info') ? { stdout: String(4 * 1024 ** 3) } : {},
    );
    const failure = await serverUp({ source }, { run, platform: { platform: 'linux' } }).catch(
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ code: 'LOW_MEMORY' });
    expect(JSON.stringify(failure)).not.toContain('Docker Desktop');
  });
});
