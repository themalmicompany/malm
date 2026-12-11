import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  resolveClaudeMarketplacePlugin,
  selectPublicGitProject,
  verifyPublicGitCheckout,
} from './snapshot-public-git.ts';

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

test('a marketplace checkout at the wrong commit reports the revision, not the marketplace', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-git-market-pin-'));
  try {
    await mkdir(join(directory, '.git'), { recursive: true });
    await writeFile(join(directory, '.git/HEAD'), `${'a'.repeat(40)}\n`);
    await expect(
      selectPublicGitProject(directory, 'b'.repeat(40), {
        marketplace: true,
        selector: 'demo',
        version: '1.0.0',
      }),
    ).rejects.toThrow('The Git source checkout does not match the pinned revision.');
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

const marketplace = async (
  entries: unknown,
  files: Record<string, string> = {},
  metadata?: object,
) => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-market-'));
  await mkdir(join(directory, '.claude-plugin'), { recursive: true });
  await writeFile(
    join(directory, '.claude-plugin/marketplace.json'),
    JSON.stringify({ name: 'market', ...(metadata ? { metadata } : {}), plugins: entries }),
  );
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(directory, path, '..'), { recursive: true });
    await writeFile(join(directory, path), content);
  }
  return directory;
};

test('a marketplace plugin resolves to its folder at the pinned version', async () => {
  const directory = await marketplace(
    [{ name: 'demo', source: './plugins/demo', version: '1.0.0' }],
    { 'plugins/demo/.claude-plugin/plugin.json': JSON.stringify({ name: 'demo' }) },
  );
  try {
    await expect(resolveClaudeMarketplacePlugin(directory, 'demo', '1.0.0')).resolves.toBe(
      'plugins/demo',
    );
    await expect(resolveClaudeMarketplacePlugin(directory, 'demo', '1.0.1')).rejects.toThrow(
      'is version 1.0.0 at this commit, not 1.0.1',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a marketplace plugin manifest version wins over the entry and pluginRoot prefixes a bare source', async () => {
  const directory = await marketplace(
    [{ name: 'demo', source: 'demo', version: '1.0.0' }],
    {
      'plugins/demo/.claude-plugin/plugin.json': JSON.stringify({ name: 'demo', version: '2.0.0' }),
    },
    { pluginRoot: './plugins' },
  );
  try {
    await expect(resolveClaudeMarketplacePlugin(directory, 'demo', '2.0.0')).resolves.toBe(
      'plugins/demo',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  ['parent traversal', '../outside'],
  ['nested traversal', './plugins/../../outside'],
  ['absolute path', '/etc'],
  ['backslash', '.\\plugins'],
])('a marketplace plugin with %s is refused', async (_name, source) => {
  const directory = await marketplace([{ name: 'demo', source, version: '1.0.0' }]);
  try {
    await expect(resolveClaudeMarketplacePlugin(directory, 'demo', '1.0.0')).rejects.toThrow(
      'must be a folder inside the marketplace repository',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a marketplace plugin from another repository, a missing or duplicated entry is refused', async () => {
  const directory = await marketplace([
    { name: 'remote', source: { source: 'github', repo: 'example/remote' }, version: '1.0.0' },
    { name: 'twice', source: './a', version: '1.0.0' },
    { name: 'twice', source: './b', version: '1.0.0' },
  ]);
  try {
    await expect(resolveClaudeMarketplacePlugin(directory, 'remote', '1.0.0')).rejects.toThrow(
      'loads from outside the marketplace repository',
    );
    await expect(resolveClaudeMarketplacePlugin(directory, 'twice', '1.0.0')).rejects.toThrow(
      'exactly once',
    );
    await expect(resolveClaudeMarketplacePlugin(directory, 'absent', '1.0.0')).rejects.toThrow(
      'exactly once',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a marketplace file or plugin manifest behind a symlink is refused', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'malm-outside-'));
  const directory = await mkdtemp(join(tmpdir(), 'malm-market-link-'));
  try {
    await mkdir(join(outside, '.claude-plugin'), { recursive: true });
    await writeFile(
      join(outside, '.claude-plugin/marketplace.json'),
      JSON.stringify({ plugins: [{ name: 'demo', source: './', version: '1.0.0' }] }),
    );
    await symlink(join(outside, '.claude-plugin'), join(directory, '.claude-plugin'));
    await expect(resolveClaudeMarketplacePlugin(directory, 'demo', '1.0.0')).rejects.toThrow(
      'is a symlink',
    );
    const linked = await marketplace([
      { name: 'demo', source: './plugins/demo', version: '1.0.0' },
    ]);
    try {
      await mkdir(join(linked, 'plugins'), { recursive: true });
      await symlink(outside, join(linked, 'plugins/demo'));
      await expect(resolveClaudeMarketplacePlugin(linked, 'demo', '1.0.0')).rejects.toThrow(
        'is a symlink',
      );
    } finally {
      await rm(linked, { recursive: true, force: true });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
