import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { pluginTreeProof } from './package-command.ts';
import { inspectPluginTree } from './plugin-inspection.ts';
import { pluginTreeSchema } from './plugin-inspection.schema.ts';

let candidate: string;
beforeEach(async () => {
  candidate = await realpath(await mkdtemp(join(tmpdir(), 'malm-plugin-proof-')));
});
afterEach(async () => {
  await rm(candidate, { recursive: true, force: true });
});

const target = { kind: 'plugin' as const, format: 'claude' as const };
const writePlugin = async (version = '1.2.3') => {
  const root = join(candidate, 'opt/malm/plugin');
  await mkdir(join(root, '.claude-plugin'), { recursive: true });
  await mkdir(join(root, 'skills/greet'), { recursive: true });
  await mkdir(join(root, 'node_modules/dep'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'demo-plugin', version }));
  await writeFile(
    join(root, '.claude-plugin/plugin.json'),
    JSON.stringify({ name: 'demo-plugin', version }),
  );
  await writeFile(join(root, 'skills/greet/SKILL.md'), '---\nname: greet\n---\n');
  await writeFile(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { docs: {} } }));
  await mkdir(join(root, 'hooks'));
  await writeFile(join(root, 'node_modules/dep/index.js'), 'ignored');
  return root;
};
const prove = (version = '1.2.3') => {
  const output = join(candidate, 'out.json');
  execFileSync(
    process.execPath,
    [
      '-e',
      pluginTreeProof,
      '--',
      candidate,
      join(candidate, 'opt/malm/plugin'),
      'demo-plugin',
      version,
      output,
    ],
    { stdio: 'pipe' },
  );
  return output;
};

test('the proof summarises the installed plugin and inspection reads the same facts as a host build', async () => {
  await writePlugin();
  const tree = pluginTreeSchema.parse(JSON.parse(await readFile(prove(), 'utf8')));
  expect(tree.entries.some((entry) => entry.path.startsWith('node_modules'))).toBe(false);
  await expect(inspectPluginTree(tree, target)).resolves.toStrictEqual({
    identity: { name: 'demo-plugin', version: '1.2.3' },
    format: 'claude',
    inspection: { kind: 'plugin', skills: ['greet'], mcp_servers: ['docs'], extensions: ['hooks'] },
  });
});

test('the proof refuses a different package version and any link in the package', async () => {
  const root = await writePlugin();
  expect(() => prove('9.9.9')).toThrow(/identity differs/u);
  await symlink('/etc/passwd', join(root, 'leak'));
  expect(() => prove()).toThrow(/links are not supported/u);
});

test('inspection refuses a tree path that leaves the package', async () => {
  await expect(
    inspectPluginTree(
      pluginTreeSchema.parse({
        name: 'demo-plugin',
        version: '1.2.3',
        entries: [{ path: '../escape.json', kind: 'file', content: '{}' }],
      }),
      target,
    ),
  ).rejects.toThrow('invalid path');
});

test.each([
  ['codex', '.codex-plugin/plugin.json', {}],
  [
    'agent-plugins',
    'plugin.json',
    { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json' },
  ],
] as const)(
  'a %s package is inspected as that format, not forced to claude',
  async (format, manifest, extra) => {
    const root = await writePlugin();
    await mkdir(join(root, '.codex-plugin'), { recursive: true });
    await writeFile(
      join(root, manifest),
      JSON.stringify({ name: 'demo-plugin', version: '1.2.3', ...extra }),
    );
    const tree = pluginTreeSchema.parse(JSON.parse(await readFile(prove(), 'utf8')));
    await expect(inspectPluginTree(tree, { kind: 'plugin', format })).resolves.toMatchObject({
      format,
      identity: { name: 'demo-plugin', version: '1.2.3' },
    });
  },
);

test('an OpenCode package is inspected with its entry', async () => {
  const root = await writePlugin();
  await writeFile(join(root, 'index.js'), 'export default {};');
  const tree = pluginTreeSchema.parse(JSON.parse(await readFile(prove(), 'utf8')));
  await expect(
    inspectPluginTree(tree, { kind: 'plugin', format: 'opencode', entry: './index.js' }),
  ).resolves.toMatchObject({ format: 'opencode', entry: './index.js' });
});
