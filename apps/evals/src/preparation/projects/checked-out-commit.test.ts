import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { readCheckedOutCommit } from './checked-out-commit.ts';

test('resolves a detached HEAD and a symbolic ref to the commit ID', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-git-head-'));
  try {
    const git = join(directory, '.git');
    await mkdir(git, { recursive: true });
    await writeFile(join(git, 'HEAD'), `${'a'.repeat(40)}\n`);
    expect(await readCheckedOutCommit(git)).toBe('a'.repeat(40));

    await writeFile(join(git, 'HEAD'), 'ref: refs/heads/main\n');
    await mkdir(join(git, 'refs', 'heads'), { recursive: true });
    await writeFile(join(git, 'refs', 'heads', 'main'), `${'b'.repeat(40)}\n`);
    expect(await readCheckedOutCommit(git)).toBe('b'.repeat(40));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
