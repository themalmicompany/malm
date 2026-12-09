import { createHash } from 'node:crypto';
import type * as FsPromises from 'node:fs/promises';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  claudeInstallation,
  claudeVersion,
} from '../../apps/evals/src/agents/claude/installation.ts';
import { codexInstallation, codexVersion } from '../../apps/evals/src/agents/codex/installation.ts';
import {
  opencodeInstallation,
  opencodeVersion,
} from '../../apps/evals/src/agents/opencode/installation.ts';
import { executePreparationDocker } from '../../apps/evals/src/preparation/docker/runner.ts';
import { buildLocalRuntimeImages } from './local-runtime-images.ts';
import { exportImage } from './runtime-images.ts';

vi.mock('../../apps/evals/src/preparation/docker/runner.ts', () => ({
  executePreparationDocker: vi.fn(),
}));
vi.mock('./runtime-images.ts', () => ({ exportImage: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const archiveFor = (reference: string) => `synthetic exported bytes for ${reference}`;
const descriptorFor = (reference: string) => ({
  image_id: `sha256:${digest(`OCI manifest ${reference}`)}`,
  image_bytes: 4096,
  unpacked_bytes: 10240,
  bytes: Buffer.byteLength(archiveFor(reference)),
  sha256: digest(archiveFor(reference)),
});
const archive = archiveFor('x');
const descriptor = descriptorFor('x');
const dockerId = `sha256:${digest('Docker image ID')}`;
const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
let root: string;
let destination: string;

beforeEach(async () => {
  vi.clearAllMocks();
  root = await mkdtemp(join(await realpath(tmpdir()), 'local-runtime-test-'));
  destination = join(root, 'bundle');
  const assets = join(root, 'assets');
  vi.stubEnv('MALM_EVAL_RUNTIME_DIR', assets);
  const readiness = join(assets, 'preparation/interfaces/mcp-readiness');
  const recorder = join(assets, 'evidence/cli-recorder');
  const runtime = join(assets, 'preparation/runtime');
  await Promise.all(
    [readiness, recorder, runtime].map((directory) => mkdir(directory, { recursive: true })),
  );
  await Promise.all([
    writeFile(join(runtime, 'runtime-base.Dockerfile'), 'FROM synthetic AS runtime-base'),
    writeFile(join(runtime, 'agents.Dockerfile'), 'FROM runtime-base'),
    writeFile(join(recorder, 'cli-recorder.mjs'), 'recorder'),
    writeFile(join(readiness, 'inspect-http.mjs'), 'http'),
    writeFile(join(readiness, 'inspect-stdio.mjs'), 'stdio'),
    writeFile(join(runtime, 'runtime-images.json'), 'invalid previous catalog'),
    ...[
      'runtime/review.Dockerfile',
      'review-adapter.py',
      'runtime/model-proxy.py',
      'backends/opencode_backend.py',
    ].map(async (file) => {
      const path = join(assets, 'execution/review', file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `${file}\n# The reviewer's agent CLI layer.\n`);
    }),
  ]);
  vi.mocked(executePreparationDocker).mockImplementation((args) =>
    Promise.resolve({
      stdout:
        args[1] === 'inspect'
          ? dockerId
          : args[0] === 'run'
            ? `${claudeVersion} ${codexVersion} ${opencodeVersion}`
            : '',
      stderr: '',
    }),
  );
  vi.mocked(exportImage).mockImplementation(async (reference, path) => {
    await writeFile(path, archiveFor(reference), { mode: 0o600 });
    return descriptorFor(reference);
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

test('builds one agent runtime per kind, an all-agents runtime and one reviewer image per kind beside their archives', async () => {
  await buildLocalRuntimeImages(destination);
  const builds = vi
    .mocked(executePreparationDocker)
    .mock.calls.filter(([args]) => args[0] === 'build' && args[1] === '--platform')
    .map(([args]) => args);
  for (const args of builds) {
    expect(args.slice(0, 4)).toStrictEqual(['build', '--platform', platform, '--tag']);
    expect(args[4]).toMatch(/^malm-eval-runtime:[a-f0-9]{64}$/u);
  }
  const agentImages = builds.map((args) => args[4]);
  expect(new Set(agentImages).size).toBe(4);
  const exported = vi.mocked(exportImage).mock.calls.map(([name]) => name);
  expect(exported.slice(0, 4)).toStrictEqual(agentImages);
  expect(exported).toHaveLength(7);
  for (const name of exported.slice(4)) {
    expect(name).toMatch(/^malm-judge:[a-f0-9]{64}$/u);
  }
  const catalogPath = join(destination, 'runtime-images.json');
  const archiveEntry = (name: string | undefined) => {
    const described = descriptorFor(name ?? '');
    return {
      image_id: described.image_id,
      image_bytes: described.image_bytes,
      unpacked_bytes: described.unpacked_bytes,
      archive: {
        key: `runtime-images/objects/${described.sha256}.tar.gz`,
        bytes: described.bytes,
        sha256: described.sha256,
      },
    };
  };
  expect(JSON.parse(await readFile(catalogPath, 'utf8'))).toStrictEqual({
    schema_version: 1,
    platform,
    recipe_sha256: digest(
      JSON.stringify({ platform, references: exported, image_identity: 'oci-manifest-v1' }),
    ),
    images: [
      ...[
        [claudeInstallation.id],
        [codexInstallation.id],
        [opencodeInstallation.id],
        [claudeInstallation.id, codexInstallation.id, opencodeInstallation.id],
      ].map((installations, index) => ({
        kind: 'agent',
        installations,
        reference: exported[index],
        ...archiveEntry(exported[index]),
      })),
      ...[claudeInstallation, codexInstallation, opencodeInstallation].map(
        (installation, index) => ({
          kind: 'judge',
          installations: [installation.id],
          reference: exported[index + 4],
          ...archiveEntry(exported[index + 4]),
        }),
      ),
    ],
  });
  for (const name of exported) {
    const archivePath = join(destination, 'runtime-images', `${descriptorFor(name).sha256}.tar.gz`);
    expect(await readFile(archivePath, 'utf8')).toBe(archiveFor(name));
    expect((await stat(archivePath)).mode & 0o077).toBe(0);
  }
  for (const path of [destination, catalogPath]) {
    expect((await stat(path)).mode & 0o077).toBe(0);
  }
  expect((await readdir(root)).sort()).toStrictEqual(['assets', 'bundle']);
});

test.each([
  { label: 'wrong length', fields: { bytes: descriptor.bytes + 1 }, message: /length/u },
  { label: 'wrong hash', fields: { sha256: digest('other bytes') }, message: /digest/u },
  { label: 'malformed OCI identity', fields: { image_id: 'tag:latest' }, message: /image_id/u },
])('rejects $label without publishing', async ({ fields, message }) => {
  vi.mocked(exportImage).mockImplementationOnce(async (_reference, path) => {
    await writeFile(path, archive);
    return { ...descriptor, ...fields };
  });
  await expect(buildLocalRuntimeImages(destination)).rejects.toThrow(message);
  expect(await readdir(root)).toStrictEqual(['assets']);
});

test('rejects missing archive bytes even when the descriptor is valid', async () => {
  vi.mocked(exportImage).mockResolvedValueOnce(descriptor);
  await expect(buildLocalRuntimeImages(destination)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(root)).toStrictEqual(['assets']);
});

test('cleans up an interrupted export and can retry the same path', async () => {
  vi.mocked(exportImage).mockImplementationOnce(async (_reference, path) => {
    await writeFile(path, 'partial export');
    throw new Error('Runtime image export failed.');
  });
  await expect(buildLocalRuntimeImages(destination)).rejects.toThrow('export failed');
  expect(await readdir(root)).toStrictEqual(['assets']);
  await buildLocalRuntimeImages(destination);
  expect((await stat(join(destination, 'runtime-images.json'))).isFile()).toBe(true);
});

test('cleans up an incomplete publication and can retry the same path', async () => {
  const { rename: move } = await vi.importActual<typeof FsPromises>('node:fs/promises');
  vi.mocked(rename).mockImplementation(async (source, target) => {
    if (target === join(destination, 'runtime-images.json')) {
      expect(await readdir(destination)).toStrictEqual(['runtime-images']);
      throw new Error('Catalog publication failed.');
    }
    await move(source, target);
  });
  try {
    await expect(buildLocalRuntimeImages(destination)).rejects.toThrow('publication failed');
    expect(await readdir(root)).toStrictEqual(['assets']);
  } finally {
    vi.mocked(rename).mockImplementation(move);
  }
  await buildLocalRuntimeImages(destination);
  expect((await stat(join(destination, 'runtime-images.json'))).isFile()).toBe(true);
});

test('refuses traversal, symlink parents and an existing destination before export', async () => {
  const linked = join(root, 'linked');
  await symlink(root, linked, 'dir');
  await mkdir(destination);
  await expect(buildLocalRuntimeImages(`${root}/assets/../new`)).rejects.toThrow('traversal');
  await expect(buildLocalRuntimeImages(join(linked, 'new'))).rejects.toThrow('canonical');
  await expect(buildLocalRuntimeImages(destination)).rejects.toThrow('already exists');
  expect(exportImage).not.toHaveBeenCalled();
});

test('preserves a conflicting destination created before publication', async () => {
  vi.mocked(exportImage).mockImplementationOnce(async (_reference, path) => {
    await mkdir(destination);
    await writeFile(path, archive);
    return descriptor;
  });
  await expect(buildLocalRuntimeImages(destination)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await readdir(destination)).toStrictEqual([]);
  expect((await readdir(root)).sort()).toStrictEqual(['assets', 'bundle']);
});

test('rejects a reviewer archive that differs from its descriptor without publishing', async () => {
  vi.mocked(exportImage)
    .mockImplementationOnce(async (reference, path) => {
      await writeFile(path, archiveFor(reference));
      return descriptorFor(reference);
    })
    .mockImplementationOnce(async (reference, path) => {
      await writeFile(path, archiveFor(reference));
      return { ...descriptorFor(reference), sha256: digest('other bytes') };
    });
  await expect(buildLocalRuntimeImages(destination)).rejects.toThrow(/digest/u);
  expect(await readdir(root)).toStrictEqual(['assets']);
});
