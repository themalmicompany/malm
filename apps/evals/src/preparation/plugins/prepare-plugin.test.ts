import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create } from 'tar';
import { evalConfigSchema } from '@malm/eval-contracts';
import { config, candidate } from '../../execution/rerun.fixture.ts';

const observed = vi.hoisted((): { project: string[] } => ({ project: [] }));
vi.mock('../runtime/build-image.ts', () => ({
  ensureRuntimeImage: () => Promise.resolve(candidate.runtime),
}));
vi.mock('../runtime/build-source-image.ts', () => ({
  buildSourceImage: () => Promise.resolve(candidate.runtime),
}));
vi.mock('../runtime/preserve-shell-path.ts', () => ({
  preserveShellPath: () => Promise.resolve(candidate.runtime),
}));
vi.mock('../../agents/configure-plugin.ts', () => ({
  requirePluginCompatibility: () => undefined,
}));
vi.mock('./inspect-plugin.ts', () => ({
  inspectPlugin: async (root: string) => {
    observed.project = (await readdir(root, { recursive: true })).sort();
    return {
      identity: { name: 'example' },
      format: 'agent-plugins',
      inspection: { kind: 'plugin', skills: [], mcp_servers: [], extensions: [] },
    };
  },
}));
const { preparePlugin } = await import('./prepare-plugin.ts');

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'malm-plugin-archive-'));
  observed.project = [];
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const prepare = async (entries: string[]) => {
  const preparationDirectory = join(directory, 'preparation');
  await mkdir(preparationDirectory);
  await create(
    { cwd: directory, file: join(preparationDirectory, 'candidate.tgz'), gzip: true },
    entries,
  );
  return preparePlugin({
    config: evalConfigSchema.parse({
      ...config,
      source: { kind: 'npm', package: 'example', version: '1.0.0' },
      interface: { kind: 'plugin', commands: ['example'] },
    }),
    preparationDirectory,
    evaluationDirectory: directory,
  });
};

const writePackage = async () => {
  await mkdir(join(directory, 'package', 'lib'), { recursive: true });
  await writeFile(
    join(directory, 'package', 'package.json'),
    '{"name":"example","version":"1.0.0"}',
  );
  await writeFile(join(directory, 'package', 'lib', 'index.js'), 'export {};');
};

test('a plugin archive is extracted under the project without its package/ prefix', async () => {
  await writePackage();
  await prepare(['package']);
  expect(observed.project).toStrictEqual(['lib', join('lib', 'index.js'), 'package.json']);
});

test('a plugin archive with a symbolic link is refused', async () => {
  await writePackage();
  await symlink('/etc/passwd', join(directory, 'package', 'escape'));
  await expect(prepare(['package'])).rejects.toThrow(
    'Plugin archives must contain regular files and directories; links are not supported.',
  );
});

test('a plugin archive entry outside package/ is refused', async () => {
  await writePackage();
  await mkdir(join(directory, 'other'));
  await writeFile(join(directory, 'other', 'file.txt'), 'outside');
  await expect(prepare(['package', 'other'])).rejects.toThrow(
    'Plugin archive paths must remain inside package/.',
  );
});
