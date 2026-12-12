import { expect, test } from 'vitest';
import { providerPreparedImageSchema } from './provider-image.schema.ts';

const record = {
  protocol: 'provider_prepared_image_v1' as const,
  provider: 'example-sandbox',
  image: 'example-template:2026-12-12',
  image_id: 'example-image-id',
  dockerfile_sha256: 'a'.repeat(64),
  dockerfile_bytes: 2048,
  context_sha256: 'b'.repeat(64),
  platform: 'linux/arm64' as const,
};

test('a provider image record keeps the provider identity and the Dockerfile hash', () => {
  expect(providerPreparedImageSchema.parse(record)).toStrictEqual(record);
});

test('a provider image record requires a Dockerfile hash and no registry digest', () => {
  expect(
    providerPreparedImageSchema.safeParse({ ...record, dockerfile_sha256: undefined }).success,
  ).toBe(false);
  expect(providerPreparedImageSchema.safeParse({ ...record, digest: 'sha256:1' }).success).toBe(
    false,
  );
});

test('a provider image record keeps its names one line and never claims Kubernetes', () => {
  expect(
    providerPreparedImageSchema.safeParse({ ...record, image: 'template latest' }).success,
  ).toBe(false);
  expect(providerPreparedImageSchema.safeParse({ ...record, provider: 'kubernetes' }).success).toBe(
    false,
  );
});
