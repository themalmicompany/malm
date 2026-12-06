import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { verifyPublicGitCheckout } from './snapshot-public-git.ts';

test('refuses a checkout whose HEAD does not match the pinned revision', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-git-pin-'));
  try {
    const git = join(directory, '.git');
    await mkdir(git, { recursive: true });
    await writeFile(join(git, 'HEAD'), `${'a'.repeat(40)}\n`);
    await expect(verifyPublicGitCheckout(directory, 'b'.repeat(40))).rejects.toThrow(
      'does not match the pinned revision',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('refuses a checkout that carries a .gitmodules file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-git-sub-'));
  try {
    const git = join(directory, '.git');
    await mkdir(git, { recursive: true });
    await writeFile(join(git, 'HEAD'), `${'a'.repeat(40)}\n`);
    await writeFile(join(directory, '.gitmodules'), '[submodule "x"]\n\tpath = x\n');
    await expect(verifyPublicGitCheckout(directory, 'a'.repeat(40))).rejects.toThrow(
      'Git submodules are unsupported',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('resolves the selected directory for a matching checkout', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-git-ok-'));
  try {
    const git = join(directory, '.git');
    await mkdir(git, { recursive: true });
    await writeFile(join(git, 'HEAD'), `${'a'.repeat(40)}\n`);
    await mkdir(join(directory, 'sub'));
    await expect(verifyPublicGitCheckout(directory, 'a'.repeat(40), 'sub')).resolves.toBe(
      join(directory, 'sub'),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
