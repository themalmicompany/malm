import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';

test('the published CLI requires no npm version, because Node 22 ships npm 10', async () => {
  const manifest: unknown = JSON.parse(
    await readFile(join(import.meta.dirname, '../../apps/cli/package.json'), 'utf8'),
  );
  expect(manifest).toMatchObject({ engines: { node: '>=22.14' } });
  expect(manifest).not.toHaveProperty('engines.npm');
});
