import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { k3dApiPort, registryPort, serverUp } from './lifecycle.ts';
import { registryPkiPaths } from './pki.ts';
import { k3dImage, k3sImage, preparationBuilderRepository, pushToolImage } from './images.ts';
import {
  controllerArtifactDir,
  engineReply,
  firstReply,
  registryCreateBinds,
  serverRunner,
} from './registry.fixture.ts';

const boundary = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: () => Promise.resolve([]),
}));

const pushDigest = `sha256:${'d'.repeat(64)}`;
const builderContentImage = `${preparationBuilderRepository}:sha-${'1'.repeat(12)}`;
const runtimeSha256 = 'f'.repeat(64);

const runner = (respond: Parameters<typeof serverRunner>[0]) => {
  const tools = serverRunner(respond);
  const run = async (argv: string[]) => {
    const result = await tools.run(argv);
    const artifactDir = controllerArtifactDir(argv);
    if (artifactDir && result.code === 0) {
      await cp(join(source, '.local/eval-artifact'), join(artifactDir, '.local/eval-artifact'), {
        recursive: true,
      });
    }
    return result;
  };
  return { calls: tools.calls, run };
};

const builderReply = (argv: string[]) =>
  argv[0] === 'bash' && argv[1]?.endsWith('/build-preparation-builder.sh')
    ? { stdout: `${builderContentImage}\n` }
    : undefined;

const pushToolReply = (argv: string[]) =>
  argv.includes(pushToolImage) ? { stdout: `${pushDigest}\n` } : undefined;

const defaultRespond = firstReply([engineReply(), builderReply, pushToolReply]);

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
