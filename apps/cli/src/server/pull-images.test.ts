import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { pullControllerImages } from './controller-images.ts';
import { k3dImage, pushToolImage } from './images.ts';
import { nodeImageListing, registryCreateBinds } from './registry.fixture.ts';
import { serverUp } from './lifecycle.ts';
import type { ServerImages } from './server-images.schema.ts';
import { readServerImages } from './server-images.ts';
import { readServerState, serverDirectory } from './state.ts';

vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: vi.fn(),
  listCredentialProfiles: () => Promise.resolve([]),
}));

const hex = (character: string) => character.repeat(64);
const ghcr = (name: string, character: string) =>
  `ghcr.io/themalmicompany/malm-${name}@sha256:${hex(character)}`;
const platformImages = (seed: string) => ({
  api: ghcr('api', seed),
  controller: ghcr('controller', '1'),
  compute: ghcr('compute', '2'),
  builder: ghcr('preparation-builder', '3'),
  runtime_images: [
    {
      kind: 'agent' as const,
      reference: ghcr('runtime', '4'),
      digest: `sha256:${hex('4')}`,
    },
    {
      kind: 'reviewer' as const,
      reference: ghcr('runtime', '5'),
      digest: `sha256:${hex('5')}`,
    },
  ],
  runtime_sha256: hex('6'),
  runtime_catalog_sha256: hex('7'),
});
const manifest: ServerImages = {
  schema_version: 1,
  version: '0.1.1',
  commit: 'a'.repeat(40),
  platforms: { 'linux/amd64': platformImages('8'), 'linux/arm64': platformImages('9') },
};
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
const imageId = `sha256:${hex('a')}`;

let home: string;
let source: string;
let packageRoot: string;

const runner = (options: { engine?: string; copyDigest?: (source: string) => string } = {}) => {
  const calls: string[][] = [];
  const run = (argv: string[]) => {
    calls.push(argv);
    const command = argv.join(' ');
    let stdout = '';
    if (command === 'docker info --format {{.MemTotal}}') {
      stdout = `${String(8 * 1024 ** 3)}\n`;
    } else if (command === 'docker info --format {{.OSType}}/{{.Architecture}}') {
      stdout = `${options.engine ?? 'linux/aarch64'}\n`;
    } else if (argv.slice(0, 3).join(' ') === 'docker image inspect') {
      stdout = `${imageId}\n`;
    } else if (argv.includes(pushToolImage)) {
      const origin = argv.find((argument) => argument.startsWith('docker://ghcr.io/')) ?? '';
      stdout = `${(options.copyDigest ?? ((from) => from.slice(from.indexOf('@') + 1)))(origin)}\n`;
    } else if (argv[0] === 'docker' && argv[1] === 'inspect') {
      return Promise.resolve(
        argv[3] === '{"id":{{json .Id}},"binds":{{json .HostConfig.Binds}}}'
          ? {
              code: 0,
              stdout: JSON.stringify({ id: 'c'.repeat(64), binds: registryCreateBinds(calls) }),
              stderr: '',
            }
          : {
              code: 1,
              stdout: '',
              stderr: `Error response from daemon: No such container: ${argv.at(-1) ?? ''}`,
            },
      );
    } else if (nodeImageListing(argv) !== undefined) {
      stdout = nodeImageListing(argv) ?? '';
    } else if (argv.includes(k3dImage) && argv.includes('kubeconfig')) {
      stdout = k3dKubeconfig;
    }
    return Promise.resolve({ code: 0, stdout, stderr: '' });
  };
  return { calls, run };
};

const up = (
  dependencies: { run: ReturnType<typeof runner>['run']; packageRoot?: string },
  options: { source?: string } = { source },
) =>
  serverUp(options, {
    ...dependencies,
    platform: { platform: 'linux' },
    portInUse: () => Promise.resolve(false),
    stdinIsTty: false,
  });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'malm-pull-home-'));
  source = join(home, 'checkout');
  packageRoot = join(home, 'package');
  await mkdir(join(source, 'charts/malm'), { recursive: true });
  await mkdir(join(source, 'apps/api'), { recursive: true });
  await mkdir(packageRoot);
  await writeFile(join(source, 'charts/malm/Chart.yaml'), 'apiVersion: v2\nname: malm\n');
  await writeFile(join(source, 'apps/api/Dockerfile'), 'FROM scratch\n');
  vi.stubGlobal('MALM_CLI_VERSION', '0.1.1');
  vi.stubEnv('MALM_HOME', join(home, 'state'));
  vi.stubEnv('ANTHROPIC_API_KEY', undefined);
  vi.stubEnv('OPENAI_API_KEY', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const copies = (calls: string[][]) =>
  calls.filter((argv) => argv.includes(pushToolImage)).map((argv) => argv.slice(-2));

describe('server up with a bundled release manifest', () => {
  test('pulls the engine platform by digest and builds nothing', async () => {
    await writeFile(join(packageRoot, 'server-images.json'), JSON.stringify(manifest));
    const { calls, run } = runner({ engine: 'linux/aarch64' });
    await up({ run, packageRoot });

    const arm = manifest.platforms['linux/arm64'];
    expect(copies(calls)).toStrictEqual([
      [
        `docker://${arm.controller}`,
        `docker://k3d-malm-registry:5000/malm/controller:sha-${hex('1').slice(0, 12)}`,
      ],
      [
        `docker://${arm.compute}`,
        `docker://k3d-malm-registry:5000/malm/eval/compute:sha-${hex('2').slice(0, 12)}`,
      ],
      [
        `docker://${arm.builder}`,
        `docker://k3d-malm-registry:5000/malm/preparation-builder:sha-${hex('3').slice(0, 12)}`,
      ],
    ]);
    expect(calls).toContainEqual(['docker', 'pull', '--quiet', arm.api]);
    expect(calls.some((argv) => argv[0] === 'bash' || argv[1] === 'build')).toBe(false);
    expect(calls.some((argv) => argv.includes('--preserve-digests'))).toBe(true);
    expect(await readServerState()).toMatchObject({
      image_tag: `sha-${hex('a').slice(0, 12)}`,
      controller_images: {
        controller: `k3d-malm-registry:5000/malm/controller@sha256:${hex('1')}`,
        compute: `k3d-malm-registry:5000/malm/eval/compute@sha256:${hex('2')}`,
        builder: `k3d-malm-registry:5000/malm/preparation-builder@sha256:${hex('3')}`,
        runtime_sha256: hex('6'),
      },
    });
  });

  test('uses the bundled chart and AppArmor files when no source is given', async () => {
    await writeFile(join(packageRoot, 'server-images.json'), JSON.stringify(manifest));
    await mkdir(join(packageRoot, 'charts/malm'), { recursive: true });
    const { calls, run } = runner();
    await up({ run, packageRoot }, {});

    const chart = calls.find((argv) => argv.includes('upgrade'));
    expect(chart).toContain(`${join(serverDirectory(), 'chart')}:/chart:ro`);
  });

  test('a manifest for another release is refused', async () => {
    await writeFile(
      join(packageRoot, 'server-images.json'),
      JSON.stringify({ ...manifest, version: '0.1.2' }),
    );
    await expect(readServerImages(packageRoot)).rejects.toMatchObject({
      code: 'SERVER_IMAGES_INVALID',
    });
  });

  test('a digest that changes during the copy fails closed', async () => {
    await writeFile(join(packageRoot, 'server-images.json'), JSON.stringify(manifest));
    const { run } = runner({ copyDigest: () => `sha256:${hex('f')}` });
    await expect(up({ run, packageRoot })).rejects.toMatchObject({
      code: 'SERVER_IMAGE_PULL_FAILED',
      details: { image: 'malm-controller', stage: 'digest' },
    });
    expect(await readServerState()).not.toHaveProperty('controller_images');
  });

  test('an engine platform without release images is refused', async () => {
    await writeFile(join(packageRoot, 'server-images.json'), JSON.stringify(manifest));
    const { run } = runner({ engine: 'linux/riscv64' });
    await expect(up({ run, packageRoot })).rejects.toMatchObject({
      code: 'SERVER_IMAGE_PULL_FAILED',
      details: { stage: 'platform' },
    });
  });

  test('a manifest that fails its schema is refused', async () => {
    await writeFile(
      join(packageRoot, 'server-images.json'),
      JSON.stringify({
        ...manifest,
        platforms: { 'linux/amd64': manifest.platforms['linux/amd64'] },
      }),
    );
    await expect(readServerImages(packageRoot)).rejects.toMatchObject({
      code: 'SERVER_IMAGES_INVALID',
    });
  });
});

describe('server up without a bundled manifest', () => {
  test('builds from the source checkout as before', async () => {
    const { calls, run } = runner();
    await expect(up({ run, packageRoot })).rejects.toBeDefined();
    expect(copies(calls)).toStrictEqual([]);
    expect(calls.some((argv) => argv[1]?.endsWith('build-local-artifacts.sh'))).toBe(true);
    expect(calls.some((argv) => argv[1] === 'pull')).toBe(false);
  });
});

describe('pullControllerImages', () => {
  test('copies runtime images to the repository the catalog resolves and records the catalog digest', async () => {
    const { calls, run } = runner();
    const arm = manifest.platforms['linux/arm64'];
    const images = await pullControllerImages({
      run,
      images: arm,
      network: 'k3d-malm',
      sealRuntime: true,
      log: () => undefined,
    });
    expect(copies(calls).slice(0, 2)).toStrictEqual([
      [
        `docker://${arm.runtime_images[0]?.reference ?? ''}`,
        `docker://k3d-malm-registry:5000/malm/runtime/${hex('4')}:sha-${hex('4').slice(0, 12)}`,
      ],
      [
        `docker://${arm.runtime_images[1]?.reference ?? ''}`,
        `docker://k3d-malm-registry:5000/malm/runtime/${hex('5')}:sha-${hex('5').slice(0, 12)}`,
      ],
    ]);
    expect(images).toStrictEqual({
      controller: `k3d-malm-registry:5000/malm/controller@sha256:${hex('1')}`,
      compute: `k3d-malm-registry:5000/malm/eval/compute@sha256:${hex('2')}`,
      builder: `k3d-malm-registry:5000/malm/preparation-builder@sha256:${hex('3')}`,
      runtime_sha256: hex('6'),
      runtime_catalog_sha256: hex('7'),
    });
  });
});
