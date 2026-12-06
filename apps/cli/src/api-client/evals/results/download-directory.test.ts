import { mkdtemp, mkdir, realpath, rm, symlink, lstat, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import { createDownloadDirectory, createDownloadOutputDirectory } from './transfer.ts';

test('a download destination reached through a symlinked parent directory succeeds', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'malm-download-parent-'));
  try {
    const realParent = join(root, 'real-parent');
    await mkdir(realParent, { mode: 0o700 });
    const linkedParent = join(root, 'linked-parent');
    await symlink(realParent, linkedParent);

    const destination = await createDownloadOutputDirectory(join(linkedParent, 'child'), []);

    expect(destination).toBe(join(realParent, 'child'));
    const target = await lstat(destination);
    expect(target.isDirectory()).toBe(true);
    expect(target.isSymbolicLink()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('managed download directories reject a linked parent before creating a child', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'malm-download-managed-'));
  try {
    const realParent = join(root, 'real-parent');
    await mkdir(realParent);
    const linkedParent = join(root, 'linked-parent');
    await symlink(realParent, linkedParent);

    await expect(createDownloadDirectory(join(linkedParent, 'child'), [])).rejects.toMatchObject({
      code: 'DOWNLOAD_PATH_INVALID',
    });
    await expect(lstat(join(realParent, 'child'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a linked output parent does not allow an existing link at the destination', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'malm-download-destination-'));
  try {
    const realParent = join(root, 'real-parent');
    await mkdir(realParent);
    const linkedParent = join(root, 'linked-parent');
    await symlink(realParent, linkedParent);
    const destination = join(realParent, 'child');
    const target = join(root, 'unused-target');
    await symlink(target, destination);

    await expect(
      createDownloadOutputDirectory(join(linkedParent, 'child'), []),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readlink(destination)).toBe(target);
    await expect(lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
