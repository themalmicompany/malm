import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { pullControllerImages } from './release-images.ts';
import { k3dImage, pushToolImage } from './images.ts';
import { engineReply, firstReply, serverRunner } from './registry.fixture.ts';
import { serverUp } from './lifecycle.ts';
import type { ServerImages } from './server-images.schema.ts';
import { readServerImages } from './server-images.ts';
import { readServerState, serverDirectory } from './state.ts';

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
let home: string;
let source: string;
let packageRoot: string;

const osReply = (engine: string) => (argv: string[]) =>
  argv.join(' ') === 'docker info --format {{.OSType}}/{{.Architecture}}'
    ? { stdout: `${engine}\n` }
    : undefined;

const copyReply = (copyDigest: (source: string) => string) => (argv: string[]) => {
  if (!argv.includes(pushToolImage)) {
    return undefined;
  }
  const origin = argv.find((argument) => argument.startsWith('docker://ghcr.io/')) ?? '';
  return { stdout: `${copyDigest(origin)}\n` };
};

const runner = (options: { engine?: string; copyDigest?: (source: string) => string } = {}) =>
  serverRunner(
    firstReply([
      osReply(options.engine ?? 'linux/aarch64'),
      copyReply(options.copyDigest ?? ((from) => from.slice(from.indexOf('@') + 1))),
      engineReply(),
    ]),
  );

const up = (
  dependencies: { run: ReturnType<typeof runner>['run']; packageRoot?: string },
  options: { source?: string } = { source },
) =>
  serverUp(options, {
    ...dependencies,
    platform: { platform: 'linux' },
    portInUse: () => Promise.resolve(false),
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
  calls
    .filter((argv) => argv.includes(pushToolImage) && argv.includes('copy'))
    .map((argv) => argv.slice(-2));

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

  test('starts the API image and copy tool downloads before the cluster is created', async () => {
    await writeFile(join(packageRoot, 'server-images.json'), JSON.stringify(manifest));
    const { calls, run } = runner({ engine: 'linux/aarch64' });
    await up({ run, packageRoot });

    const arm = manifest.platforms['linux/arm64'];
    const first = (match: (argv: string[]) => boolean) => calls.findIndex(match);
    const apiPull = first((argv) => argv.join(' ') === `docker pull --quiet ${arm.api}`);
    const toolPull = first((argv) => argv.join(' ') === `docker pull --quiet ${pushToolImage}`);
    const clusterCreate = first(
      (argv) => argv.includes(k3dImage) && argv.includes('cluster') && argv.includes('create'),
    );
    expect(apiPull).toBeGreaterThanOrEqual(0);
    expect(toolPull).toBeGreaterThanOrEqual(0);
    expect(clusterCreate).toBeGreaterThan(Math.max(apiPull, toolPull));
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
      step: () => undefined,
    });
    // The reviewer goes first, so the agent runtime follows it.
    expect(copies(calls).slice(0, 2)).toStrictEqual([
      [
        `docker://${arm.runtime_images[1]?.reference ?? ''}`,
        `docker://k3d-malm-registry:5000/malm/runtime/${hex('5')}:sha-${hex('5').slice(0, 12)}`,
      ],
      [
        `docker://${arm.runtime_images[0]?.reference ?? ''}`,
        `docker://k3d-malm-registry:5000/malm/runtime/${hex('4')}:sha-${hex('4').slice(0, 12)}`,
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

describe('pull progress', () => {
  test('reports the image count and the megabytes done while copying', async () => {
    const steps: string[] = [];
    const { run } = serverRunner(
      firstReply([
        (argv) => {
          if (!argv.includes(pushToolImage)) {
            return undefined;
          }
          if (argv.includes('inspect')) {
            return {
              stdout: JSON.stringify({
                config: { size: 1_000_000 },
                layers: [{ size: 499_000_000 }],
              }),
            };
          }
          const origin = argv.find((argument) => argument.startsWith('docker://ghcr.io/')) ?? '';
          return { stdout: `${origin.slice(origin.indexOf('@') + 1)}\n` };
        },
        engineReply(),
      ]),
    );
    await pullControllerImages({
      run,
      images: manifest.platforms['linux/arm64'],
      network: 'k3d-malm',
      step: (text) => steps.push(text),
    });
    expect(steps).toStrictEqual([
      'Pull: malm-controller… (0/3 images)',
      'Pull: malm-controller, malm-compute… (0/3 images)',
      'Pull: malm-controller, malm-compute, malm-preparation-builder… (0/3 images)',
      'Pull: malm-compute, malm-preparation-builder… (1/3 images, 500 MB done)',
      'Pull: malm-preparation-builder… (2/3 images, 1,000 MB done)',
    ]);
  });
});

describe('parallel copies', () => {
  const arm = manifest.platforms['linux/arm64'];
  /** A runner whose copies take a moment, recording when each starts and ends. */
  const timedCopies = (fail: (source: string) => boolean = () => false) => {
    const events: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const run = async (argv: string[]) => {
      if (!argv.includes('copy')) {
        return { code: 0, stdout: '', stderr: '' };
      }
      const origin = argv.find((argument) => argument.startsWith('docker://ghcr.io/')) ?? '';
      const source = origin.slice('docker://'.length);
      events.push(`start ${source.slice(-4)}`);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      events.push(`end ${source.slice(-4)}`);
      return fail(source)
        ? { code: 1, stdout: '', stderr: 'boom' }
        : { code: 0, stdout: `${source.slice(source.indexOf('@') + 1)}\n`, stderr: '' };
    };
    return { events, run, peak: () => peak };
  };
  const pull = (run: Parameters<typeof pullControllerImages>[0]['run']) =>
    pullControllerImages({
      run,
      images: arm,
      network: 'k3d-malm',
      sealRuntime: true,
      step: () => undefined,
    });

  test('runs at most three copies at a time and starts with one reviewer image alone', async () => {
    const timed = timedCopies();
    await pull(timed.run);
    expect(timed.peak()).toBe(3);
    expect(timed.events.slice(0, 2)).toStrictEqual([
      `start ${hex('5').slice(-4)}`,
      `end ${hex('5').slice(-4)}`,
    ]);
    expect(timed.events.filter((event) => event.startsWith('start '))).toHaveLength(5);
  });

  test('a failed copy keeps its own error code and image and starts nothing new', async () => {
    const timed = timedCopies((source) => source.endsWith(hex('3')));
    await expect(pull(timed.run)).rejects.toMatchObject({
      code: 'SERVER_IMAGE_PULL_FAILED',
      details: { image: 'malm-preparation-builder', stage: 'copy', stderr: 'boom' },
    });
  });

  test('a failed reviewer copy stops the rest before they start', async () => {
    const timed = timedCopies((source) => source.endsWith(hex('5')));
    await expect(pull(timed.run)).rejects.toMatchObject({
      code: 'SERVER_IMAGE_PULL_FAILED',
      details: { image: 'reviewer runtime' },
    });
    expect(timed.events).toStrictEqual([
      `start ${hex('5').slice(-4)}`,
      `end ${hex('5').slice(-4)}`,
    ]);
  });
});
