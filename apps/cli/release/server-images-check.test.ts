import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { serverImagesSchema } from '../src/server/server-images.schema.ts';
import { checkServerImages } from './prepare-release.ts';

const placeholder = serverImagesSchema.parse(
  JSON.parse(
    readFileSync(
      new URL('../../../fixtures/server-images/placeholder.json', import.meta.url),
      'utf8',
    ),
  ),
);
const commit = 'b'.repeat(40);
const manifest = { ...placeholder, version: '0.1.1', commit };

test('accepts a manifest for this version and commit', () => {
  expect(checkServerImages(manifest, '0.1.1', commit)).toStrictEqual(manifest);
  expect(checkServerImages(manifest, '0.1.1', undefined)).toStrictEqual(manifest);
});

test('rejects another version, another commit and a malformed manifest', () => {
  expect(() => checkServerImages(manifest, '0.1.2', commit)).toThrow('expected 0.1.2');
  expect(() => checkServerImages(manifest, '0.1.1', 'c'.repeat(40))).toThrow('expected c');
  expect(() => checkServerImages({ version: '0.1.1' }, '0.1.1', commit)).toThrow();
});
