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
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { claudeInstallation } from '../../apps/evals/src/agents/claude/installation.ts';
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
const archive = 'synthetic exported bytes';
const descriptor = {
  image_id: `sha256:${digest('OCI manifest')}`,
  image_bytes: 4096,
  unpacked_bytes: 10240,
  bytes: Buffer.byteLength(archive),
  sha256: digest(archive),
};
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
    writeFile(join(runtime, 'agents.Dockerfile'), 'FROM synthetic'),
    writeFile(join(recorder, 'cli-recorder.mjs'), 'recorder'),
    writeFile(join(readiness, 'inspect-http.mjs'), 'http'),
    writeFile(join(readiness, 'inspect-stdio.mjs'), 'stdio'),
    writeFile(join(runtime, 'runtime-images.json'), 'invalid previous catalog'),
  ]);
  vi.mocked(executePreparationDocker).mockImplementation((args) =>
    Promise.resolve({ stdout: args[1] === 'inspect' ? dockerId : '', stderr: '' }),
  );
  vi.mocked(exportImage).mockImplementation(async (_reference, path) => {
    await writeFile(path, archive, { mode: 0o600 });
    return descriptor;
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

test('builds one pinned Claude recipe and publishes the OCI descriptor beside its archive', async () => {
  await buildLocalRuntimeImages(destination);
  const dockerBuild = vi
    .mocked(executePreparationDocker)
    .mock.calls.find(([args]) => args[0] === 'build');
  const reference = dockerBuild?.[0][4];
  expect(dockerBuild?.[0].slice(0, 5)).toStrictEqual([
    'build',
    '--platform',
    platform,
    '--tag',
    expect.stringMatching(/^malm-eval-runtime:[a-f0-9]{64}$/u),
  ]);
  expect(exportImage).toHaveBeenCalledExactlyOnceWith(reference, expect.any(String));
  const catalogPath = join(destination, 'runtime-images.json');
  expect(JSON.parse(await readFile(catalogPath, 'utf8'))).toStrictEqual({
    schema_version: 1,
    platform,
    recipe_sha256: digest(
      JSON.stringify({ platform, references: [reference], image_identity: 'oci-manifest-v1' }),
    ),
    images: [
      {
        kind: 'agent',
        installations: [claudeInstallation.id],
        reference,
        image_id: descriptor.image_id,
        image_bytes: descriptor.image_bytes,
        unpacked_bytes: descriptor.unpacked_bytes,
        archive: {
          key: `runtime-images/objects/${descriptor.sha256}.tar.gz`,
          bytes: descriptor.bytes,
          sha256: descriptor.sha256,
        },
      },
    ],
  });
  const archivePath = join(destination, 'runtime-images', `${descriptor.sha256}.tar.gz`);
  expect(await readFile(archivePath, 'utf8')).toBe(archive);
  for (const path of [destination, catalogPath, archivePath]) {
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
