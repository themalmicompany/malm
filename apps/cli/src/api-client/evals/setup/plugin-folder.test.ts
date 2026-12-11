import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { pluginFolderInputs } from './plugin-folder.ts';

const folder = async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-plugin-folder-'));
  for (const path of [
    'plugin/.claude-plugin/plugin.json',
    'plugin/.mcp.json',
    'plugin/skills/demo/SKILL.md',
    'plugin/.gitignore',
    'plugin/.git/HEAD',
    'plugin/node_modules/dep/index.js',
  ]) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), 'x');
  }
  return root;
};

test('a plugin folder uploads its plugin files, without dependencies, Git data or other hidden files', async () => {
  const root = await folder();
  try {
    expect(await pluginFolderInputs(root, 'plugin')).toStrictEqual([
      'plugin/.claude-plugin/plugin.json',
      'plugin/.mcp.json',
      'plugin/skills/demo/SKILL.md',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a link inside a plugin folder is refused', async () => {
  const root = await folder();
  const outside = await mkdtemp(join(tmpdir(), 'malm-outside-'));
  try {
    await symlink(outside, join(root, 'plugin/skills/escape'));
    await expect(pluginFolderInputs(root, 'plugin')).rejects.toMatchObject({
      code: 'INPUT_PATH_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test.each(['../plugin', '/tmp', 'plugin/../plugin', 'linked', 'missing'])(
  'plugin folder %s outside the configuration directory or behind a link is refused',
  async (path) => {
    const root = await folder();
    try {
      await symlink(join(root, 'plugin'), join(root, 'linked'));
      await expect(pluginFolderInputs(root, path)).rejects.toMatchObject({
        code: 'INPUT_PATH_INVALID',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
