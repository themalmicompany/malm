import { expect, test } from 'vitest';
import { serverImagesSchema } from '../src/server/server-images.schema.ts';
import { mergeServerImages } from './merge-server-images.ts';

const hex = (digit: string): string => digit.repeat(64);
const reference = (name: string, digit: string): string =>
  `ghcr.io/themalmicompany/malm-${name}@sha256:${hex(digit)}`;

const images = (digit: string) => ({
  api: reference('api', digit),
  controller: reference('controller', digit),
  compute: reference('compute', digit),
  builder: reference('preparation-builder', digit),
  runtime_images: [
    {
      kind: 'agent' as const,
      reference: reference('runtime', digit),
      digest: `sha256:${hex(digit)}`,
      installations: ['claude@2.1.308'],
    },
  ],
  runtime_sha256: hex(digit),
  runtime_catalog_sha256: hex(digit),
});
const build = (platform: 'linux/amd64' | 'linux/arm64', digit: string) => ({
  platform,
  ...images(digit),
});
const commit = 'a'.repeat(40);

test('merges both architectures into a valid manifest', () => {
  const merged = mergeServerImages('0.1.0', commit, [
    build('linux/arm64', '2'),
    build('linux/amd64', '1'),
  ]);
  expect(merged).toStrictEqual({
    schema_version: 1,
    version: '0.1.0',
    commit,
    platforms: { 'linux/amd64': images('1'), 'linux/arm64': images('2') },
  });
  expect(serverImagesSchema.parse(merged)).toStrictEqual(merged);
});

test('rejects a missing architecture, a duplicate and a reference outside ghcr', () => {
  expect(() => mergeServerImages('0.1.0', commit, [build('linux/amd64', '1')])).toThrow();
  expect(() =>
    mergeServerImages('0.1.0', commit, [build('linux/amd64', '1'), build('linux/amd64', '2')]),
  ).toThrow('Two builds were given for linux/amd64.');
  expect(() =>
    mergeServerImages('0.1.0', commit, [
      build('linux/amd64', '1'),
      { ...build('linux/arm64', '2'), api: `docker.io/malm/api@sha256:${hex('2')}` },
    ]),
  ).toThrow();
});

test('rejects a runtime reference that does not end with its digest', () => {
  const bad = {
    platform: 'linux/arm64' as const,
    ...images('2'),
    runtime_images: [
      {
        kind: 'agent' as const,
        reference: reference('runtime', '2'),
        digest: `sha256:${hex('3')}`,
        installations: ['claude@2.1.308'],
      },
    ],
  };
  expect(() => mergeServerImages('0.1.0', commit, [build('linux/amd64', '1'), bad])).toThrow();
});
