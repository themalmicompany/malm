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
    'plugin/.lsp.json',
    'plugin/skills/demo/SKILL.md',
    'plugin/.gitignore',
    'plugin/.git/HEAD',
    'plugin/node_modules/dep/index.js',
    'plugin/server/__pycache__/main.cpython-312.pyc',
    'plugin/certs/server.pem',
    'plugin/certs/id.p12',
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
      'plugin/.lsp.json',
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

const renameHint =
  'Rename the file or directory, or load the plugin from a git-repository source, then repeat setup.';
const removeHint =
  'Rename or remove the file, or load the plugin from a git-repository source, then repeat setup.';

test.each([
  ['_lib/a.js', 'INPUT_PATH_INVALID', renameHint],
  ['my notes.md', 'INPUT_PATH_INVALID', renameHint],
  ['skills/login/SKILL.md', 'INPUT_FORBIDDEN', removeHint],
  ['hooks/auth-check.sh', 'INPUT_FORBIDDEN', removeHint],
])('plugin file %s is refused with %s naming the file', async (file, code, hint) => {
  const root = await folder();
  try {
    await mkdir(join(root, 'plugin', file, '..'), { recursive: true });
    await writeFile(join(root, 'plugin', file), 'x');
    const error: unknown = await pluginFolderInputs(root, 'plugin').catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ code, hint });
    expect(String(error)).toContain(`Plugin file plugin/${file} `);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
