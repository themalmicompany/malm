import { afterEach, expect, test, vi } from 'vitest';
import type * as runtimeImagesModule from './runtime-images.ts';

const host = vi.hoisted(() => {
  const imageId = `sha256:${'a'.repeat(64)}`;
  return {
    context: { runner: 'pod' },
    requireRuntimeImage: vi.fn(),
    imageId,
    catalog: {
      schema_version: 1 as const,
      platform: 'linux/amd64' as const,
      recipe_sha256: 'b'.repeat(64),
      images: [
        {
          kind: 'agent' as const,
          installations: ['opencode@1.19.4'],
          reference: `malm-eval-runtime:${'a'.repeat(64)}`,
          image_id: imageId,
          unpacked_bytes: 1024,
          image_bytes: 1024,
          archive: {
            key: `runtime-images/objects/${'c'.repeat(64)}.tar.gz`,
            sha256: 'c'.repeat(64),
            bytes: 1024,
          },
        },
      ],
    },
  };
});

vi.mock('../docker/context.ts', () => ({
  currentPreparationDocker: () => host.context,
}));
vi.mock('./runtime-images.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof runtimeImagesModule>()),
  readRuntimeImages: () => Promise.resolve(host.catalog),
  requireRuntimeImage: host.requireRuntimeImage,
}));
import { ensureRuntimeImage } from './build-image.ts';

const config = {
  agents: [
    {
      kind: 'opencode' as const,
      model: 'openai/gpt-5',
      auth: { kind: 'api-key' as const, key_env: 'KEY' },
    },
  ],
};

afterEach(() => {
  vi.unstubAllEnvs();
  host.requireRuntimeImage.mockReset();
});

test('pod mode returns the registry-qualified runtime reference without a Docker check', async () => {
  vi.stubEnv('MALM_PREPARATION_REGISTRY_HOST', 'registry.example:5000');
  expect(await ensureRuntimeImage(config, '/tmp')).toStrictEqual({
    kind: 'docker',
    image: `registry.example:5000/malm/runtime/${'a'.repeat(64)}@${host.imageId}`,
    image_id: host.imageId,
    platform: 'linux/amd64',
    working_directory: '/workspace',
    agent_installations: ['opencode@1.19.4'],
  });
  expect(host.requireRuntimeImage.mock.calls).toStrictEqual([]);
});

test('pod mode refuses an unset registry host before any image is used', async () => {
  await expect(ensureRuntimeImage(config, '/tmp')).rejects.toMatchObject({
    code: 'PREPARATION_POD_REGISTRY_UNCONFIGURED',
  });
  expect(host.requireRuntimeImage.mock.calls).toStrictEqual([]);
});
