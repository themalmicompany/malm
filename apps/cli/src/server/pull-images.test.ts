import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { pullControllerImages } from './release-images.ts';
import { k3dImage, pushToolImage } from './images.ts';
import { engineReply, firstReply, serverRunner } from './registry.fixture.ts';
import { serverUp } from './lifecycle.ts';
import { installController } from './lifecycle/install/install.ts';
import type { ServerImages } from './server-images.schema.ts';
import { readServerImages } from './server-images.ts';
import { readK3dServerState, serverDirectory } from './state.ts';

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
      installations: ['claude@2.1.308'],
    },
    {
      kind: 'reviewer' as const,
      reference: ghcr('runtime', '5'),
      digest: `sha256:${hex('5')}`,
      installations: ['claude@2.1.308'],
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

// Compute is copied first; the images after it are copied concurrently, so their order is sorted.
const copies = (calls: string[][]) => {
  const [lead, ...rest] = calls
    .filter((argv) => argv.includes(pushToolImage) && argv.includes('copy'))
    .map((argv) => argv.slice(-2));
  return lead ? [lead, ...rest.sort(([a = ''], [b = '']) => a.localeCompare(b))] : [];
};

describe('server up with a bundled release manifest', () => {
  test('pulls the engine platform by digest and builds nothing', async () => {
    await writeFile(join(packageRoot, 'server-images.json'), JSON.stringify(manifest));
    const { calls, run } = runner({ engine: 'linux/aarch64' });
    await up({ run, packageRoot });

    const arm = manifest.platforms['linux/arm64'];
    // Compute goes first: the controller is built on it and mounts its layers.
    expect(copies(calls)).toStrictEqual([
      [
        `docker://${arm.compute}`,
        `docker://k3d-malm-registry:5000/malm/eval/compute:sha-${hex('2').slice(0, 12)}`,
      ],
      [
        `docker://${arm.controller}`,
        `docker://k3d-malm-registry:5000/malm/controller:sha-${hex('1').slice(0, 12)}`,
      ],
      [
        `docker://${arm.builder}`,
        `docker://k3d-malm-registry:5000/malm/preparation-builder:sha-${hex('3').slice(0, 12)}`,
      ],
    ]);
    expect(calls).toContainEqual(['docker', 'pull', '--quiet', arm.api]);
    expect(calls.some((argv) => argv[0] === 'bash' || argv[1] === 'build')).toBe(false);
    expect(calls.some((argv) => argv.includes('--preserve-digests'))).toBe(true);
    expect(await readK3dServerState()).toMatchObject({
      image_tag: `sha-${hex('a').slice(0, 12)}`,
      controller_images: {
        controller: `k3d-malm-registry:5000/malm/controller@sha256:${hex('1')}`,
        compute: `k3d-malm-registry:5000/malm/eval/compute@sha256:${hex('2')}`,
        builder: `k3d-malm-registry:5000/malm/preparation-builder@sha256:${hex('3')}`,
        runtime_sha256: hex('6'),
      },
    });
  });

  /** A runner whose API image pull stays pending until the cluster is created, and rejects once its signal aborts. */
  const gatedApiPull = () => {
    const base = runner({ engine: 'linux/aarch64' });
    const apiPull = `docker pull --quiet ${manifest.platforms['linux/arm64'].api}`;
    let aborted = false;
    const gate = Promise.withResolvers<undefined>();
    const isClusterCreate = (argv: string[]) =>
      argv.includes(k3dImage) && argv.includes('cluster') && argv.includes('create');
    const run = (argv: string[], options: { input?: string; signal?: AbortSignal } = {}) => {
      if (isClusterCreate(argv)) {
        gate.resolve(undefined);
      }
      if (argv.join(' ') !== apiPull) {
        return base.run(argv, options);
      }
      return new Promise<Awaited<ReturnType<typeof base.run>>>((resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
        void gate.promise.then(() => {
          resolve(base.run(argv, options));
        });
      });
    };
    return { aborted: () => aborted, run };
  };

  test('the API image pull overlaps the cluster creation', async () => {
    await writeFile(join(packageRoot, 'server-images.json'), JSON.stringify(manifest));
    const { run } = gatedApiPull();
    // The pull only finishes once the cluster is being created, so a sequential pull never settles.
    await expect(up({ run, packageRoot })).resolves.toBeDefined();
  });

  test('a failed cluster creation stops the API image pull instead of waiting for it', async () => {
    await writeFile(join(packageRoot, 'server-images.json'), JSON.stringify(manifest));
    const { aborted, run } = gatedApiPull();
    const failing: typeof run = (argv, options) =>
      argv.includes(k3dImage) && argv.includes('cluster') && argv.includes('create')
        ? Promise.resolve({ code: 1, stdout: '', stderr: 'port in use' })
        : run(argv, options);
    await expect(up({ run: failing, packageRoot })).rejects.toThrow();
    expect(aborted()).toBe(true);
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
      details: { image: 'malm-compute', stage: 'digest' },
    });
    expect(await readK3dServerState()).not.toHaveProperty('controller_images');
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

describe('the background runtime image download', () => {
  test('a keyed release install starts it once the records are published', async () => {
    await writeFile(join(packageRoot, 'server-images.json'), JSON.stringify(manifest));
    const { run } = runner();
    // Stops the install right after the start, so the test needs no cluster replies.
    const start = vi.fn(() => Promise.reject(new Error('download started')));
    await expect(
      serverUp(
        { source },
        {
          run,
          packageRoot,
          providerKeys: { anthropic: 'fixture-only-key' },
          startRuntimeDownload: start,
          platform: { platform: 'linux' },
          portInUse: () => Promise.resolve(false),
        },
      ),
    ).rejects.toThrow('download started');
    expect(start).toHaveBeenCalledOnce();
    expect((await readK3dServerState())?.controller_images?.runtime_images).toHaveLength(2);
  });
});

describe('ai-providers add on a release server', () => {
  test('the controller install starts the download once the records are published', async () => {
    await writeFile(join(packageRoot, 'server-images.json'), JSON.stringify(manifest));
    const { run } = runner();
    const start = vi.fn(() => Promise.reject(new Error('download started')));
    await expect(
      installController(
        {
          schema_version: 2,
          runtime: 'k3d',
          cluster: 'malm',
          registry: 'malm-registry',
          registry_created: true,
          status: 'ready',
          port: 3100,
          origin: 'http://127.0.0.1:3100',
          profile: 'local',
        },
        {
          run,
          packageRoot,
          startRuntimeDownload: start,
          platform: { platform: 'linux' },
          portInUse: () => Promise.resolve(false),
        },
      ),
    ).rejects.toThrow('download started');
    expect(start).toHaveBeenCalledOnce();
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
  test('records the runtime images and the catalog digest without copying any runtime image', async () => {
    const { calls, run } = runner();
    const arm = manifest.platforms['linux/arm64'];
    const images = await pullControllerImages({
      run,
      images: arm,
      network: 'k3d-malm',
      sealRuntime: true,
      step: () => undefined,
    });
    expect(copies(calls).map(([from]) => from)).toStrictEqual([
      `docker://${arm.compute}`,
      `docker://${arm.controller}`,
      `docker://${arm.builder}`,
    ]);
    expect(images).toStrictEqual({
      controller: `k3d-malm-registry:5000/malm/controller@sha256:${hex('1')}`,
      compute: `k3d-malm-registry:5000/malm/eval/compute@sha256:${hex('2')}`,
      builder: `k3d-malm-registry:5000/malm/preparation-builder@sha256:${hex('3')}`,
      runtime_sha256: hex('6'),
      runtime_catalog_sha256: hex('7'),
      runtime_images: arm.runtime_images,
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
      'Pull: malm-compute… (0/3 images)',
      'Pull: malm-controller… (1/3 images, 500 MB image size)',
      'Pull: malm-controller, malm-preparation-builder… (1/3 images, 500 MB image size)',
      'Pull: malm-preparation-builder… (2/3 images, 1,000 MB image size)',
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

  test('copies compute alone first, then the controller and builder together', async () => {
    const timed = timedCopies();
    await pull(timed.run);
    expect(timed.peak()).toBe(2);
    expect(timed.events.slice(0, 2)).toStrictEqual([
      `start ${hex('2').slice(-4)}`,
      `end ${hex('2').slice(-4)}`,
    ]);
    expect(timed.events.filter((event) => event.startsWith('start '))).toHaveLength(3);
  });

  test('a failed compute copy keeps its own error code and image and starts nothing new', async () => {
    const timed = timedCopies((source) => source.endsWith(hex('2')));
    const failure = await pull(timed.run).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'SERVER_IMAGE_PULL_FAILED',
      details: { image: 'malm-compute', stage: 'copy', stderr: 'boom' },
    });
    expect(timed.events).toStrictEqual([
      `start ${hex('2').slice(-4)}`,
      `end ${hex('2').slice(-4)}`,
    ]);
  });
});
