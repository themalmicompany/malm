import { mkdtemp, readFile, readdir, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { pathExists, writeFileAtomic } from './files.ts';

test('writeFileAtomic creates parents, applies the mode and leaves no temporary file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-files-'));
  const path = join(directory, 'nested', 'record.json');
  await writeFileAtomic(path, 'one');
  await writeFileAtomic(path, 'two', 0o640);
  expect(await readFile(path, 'utf8')).toBe('two');
  expect((await stat(path)).mode & 0o777).toBe(0o640);
  expect(await readdir(join(directory, 'nested'))).toStrictEqual(['record.json']);
});

test('pathExists is true for a dangling symlink and false for a missing path', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-files-'));
  await symlink(join(directory, 'gone'), join(directory, 'link'));
  expect(await pathExists(join(directory, 'link'))).toBe(true);
  expect(await pathExists(join(directory, 'missing'))).toBe(false);
});
