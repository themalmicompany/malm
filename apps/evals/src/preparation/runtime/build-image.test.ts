import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
  execute: vi.fn<(args: string[]) => Promise<{ stdout: string; stderr: string }>>(),
  organization: '11111111-1111-4111-8111-111111111111',
}));
vi.mock('../docker/runner.ts', () => ({ executePreparationDocker: state.execute }));
vi.mock('../docker/context.ts', () => ({
  currentPreparationDocker: () => ({ preparation: { owner: { org_id: state.organization } } }),
}));
import { buildNpmArchiveImage } from './build-image.ts';

let directory: string;
const baseImage = {
  kind: 'docker' as const,
  image: 'malm-eval-runtime:pinned',
  image_id: `sha256:${'b'.repeat(64)}`,
  platform: 'linux/amd64' as const,
  working_directory: '/workspace',
  agent_installations: ['opencode@1.19.4'],
};
const imageId = `sha256:${'a'.repeat(64)}`;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'malm-candidate-cache-'));
  await writeFile(join(directory, 'candidate.tgz'), 'candidate archive fixture');
  state.organization = '11111111-1111-4111-8111-111111111111';
  state.execute.mockReset();
  const images = new Set<string>();
  state.execute.mockImplementation((args: string[]) => {
    if (args[0] === 'image' && args[1] === 'ls') {
      return Promise.resolve({
        stdout: images.has(args.at(-1)?.slice('reference='.length) ?? '') ? imageId : '',
        stderr: '',
      });
    }
    if (args[0] === 'build') {
      images.add(args[args.indexOf('--tag') + 1] ?? '');
    }
    return Promise.resolve({ stdout: imageId, stderr: '' });
  });
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

test('unchanged npm candidate reuses the complete image identity without another build', async () => {
  const input = { directory, command: 'railway', recordCli: false, baseImage };
  const first = await buildNpmArchiveImage(input);
  const second = await buildNpmArchiveImage(input);
  const image: unknown = expect.stringMatching(/^malm-eval-[a-f0-9]{64}$/u);
  expect({
    first,
    second,
    builds: state.execute.mock.calls.filter(([args]) => args[0] === 'build').length,
  }).toStrictEqual({
    first: {
      ...baseImage,
      image,
      image_id: imageId,
      platform: process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64',
    },
    second: first,
    builds: 1,
  });
});

test('candidate bytes, command, base image and organization independently invalidate reuse', async () => {
  const input = { directory, command: 'railway', recordCli: false, baseImage };
  const images = [(await buildNpmArchiveImage(input)).image];
  await writeFile(join(directory, 'candidate.tgz'), 'changed archive fixture');
  images.push((await buildNpmArchiveImage(input)).image);
  images.push((await buildNpmArchiveImage({ ...input, command: 'another-cli' })).image);
  images.push(
    (
      await buildNpmArchiveImage({
        ...input,
        baseImage: { ...baseImage, image_id: `sha256:${'c'.repeat(64)}` },
      })
    ).image,
  );
  state.organization = '22222222-2222-4222-8222-222222222222';
  images.push((await buildNpmArchiveImage(input)).image);
  expect({
    unique: new Set(images).size,
    builds: state.execute.mock.calls.filter(([args]) => args[0] === 'build').length,
  }).toStrictEqual({ unique: 5, builds: 5 });
});
