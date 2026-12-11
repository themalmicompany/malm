import { expect, test } from 'vitest';
import { evaluationSetupConfigSchema } from '../platform/evaluation.schema.ts';

const hostedSetupConfig = {
  name: 'Example plugin',
  company: {
    id: 'example',
    name: 'Example, Inc.',
    logo_url: 'https://example.com/logo.svg',
    product: { id: 'example-plugin', name: 'Example plugin' },
  },
  env: { EXAMPLE_API_KEY: { kind: 'env' as const, from_env: 'EXAMPLE_API_KEY' } },
  agents: [
    {
      kind: 'claude' as const,
      model: 'claude-sonnet-5-5',
      auth: { kind: 'api-key' as const, key_env: 'EXAMPLE_API_KEY' },
    },
  ],
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [
    {
      id: 'help',
      prompt: 'Show the available commands.',
      requirements: [
        {
          id: 'help',
          kind: 'cli' as const,
          match: { any_of: [{ prefix: ['example', '--help'] }] },
          expect: { exit_code: 0 },
        },
      ],
    },
  ],
};

const pluginSetup = (source: unknown) => ({
  ...hostedSetupConfig,
  interface: { kind: 'plugin' as const, format: 'claude' as const, commands: ['example'] },
  source,
});
const commit = 'a'.repeat(40);
const repository = 'https://github.com/example/plugins.git';
const gitPlugin = { kind: 'git-repository', url: repository, revision: commit, directory: 'demo' };
const marketplacePlugin = {
  kind: 'marketplace',
  marketplace: { kind: 'claude', url: repository, revision: commit },
  plugin: 'demo',
  version: '1.0.0',
};
const messagesOf = (input: unknown) => {
  const result = evaluationSetupConfigSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
};

test('hosted setup loads a plugin from a pinned Git commit, a marketplace or a local folder', () => {
  for (const source of [gitPlugin, marketplacePlugin, { kind: 'local', path: 'plugins/demo' }]) {
    expect(messagesOf(pluginSetup(source))).toStrictEqual([]);
  }
});

test.each([
  ['branch', 'main'],
  ['tag', 'v1.0.0'],
  ['short commit', 'a'.repeat(12)],
  ['uppercase commit', 'A'.repeat(40)],
])('a Git or marketplace %s revision is refused as unpinned', (_name, revision) => {
  const unpinned = 'Use a full 40-character Git commit ID, not a branch or tag.';
  expect(messagesOf(pluginSetup({ ...gitPlugin, revision }))).toStrictEqual([unpinned]);
  expect(
    messagesOf(
      pluginSetup({
        ...marketplacePlugin,
        marketplace: { ...marketplacePlugin.marketplace, revision },
      }),
    ),
  ).toStrictEqual([unpinned]);
});

test.each([
  ['plain HTTP', 'http://github.com/example/plugins.git'],
  ['file URL', 'file:///etc/plugins.git'],
  ['SSH URL', 'ssh://git@github.com/example/plugins.git'],
  ['scp-style SSH', 'git@github.com:example/plugins.git'],
  ['option injection', '--upload-pack=touch /tmp/x'],
  ['embedded credentials', 'https://user:token@github.com/example/plugins.git'],
  ['query', 'https://github.com/example/plugins.git?ref=main'],
])('a Git or marketplace %s URL is refused', (_name, url) => {
  expect(messagesOf(pluginSetup({ ...gitPlugin, url }))).not.toStrictEqual([]);
  expect(
    messagesOf(
      pluginSetup({ ...marketplacePlugin, marketplace: { ...marketplacePlugin.marketplace, url } }),
    ),
  ).not.toStrictEqual([]);
});

test.each([
  ['parent traversal', { ...gitPlugin, directory: '../outside' }],
  ['absolute directory', { ...gitPlugin, directory: '/etc' }],
  ['nested traversal', { ...gitPlugin, directory: 'demo/../../outside' }],
  ['folder traversal', { kind: 'local', path: '../plugin' }],
  ['absolute folder', { kind: 'local', path: '/tmp/plugin' }],
  ['plugin name with a slash', { ...marketplacePlugin, plugin: '../demo' }],
  ['plugin name with a separator', { ...marketplacePlugin, plugin: 'team/demo' }],
  ['version range', { ...marketplacePlugin, version: '^1.0.0' }],
  ['Git build', { ...gitPlugin, build: { kind: 'node', package_manager: 'npm' } }],
])('a plugin source with a %s is refused', (_name, source) => {
  expect(messagesOf(pluginSetup(source))).not.toStrictEqual([]);
});

test('Git and marketplace sources are refused for interfaces other than plugins', () => {
  const cli = { kind: 'cli' as const, command: 'demo' };
  expect(messagesOf({ ...pluginSetup(gitPlugin), interface: cli })).toContain(
    'Git repository sources load plugins only on this server. Publish the CLI or MCP server package and use source.kind npm, or upload a built executable with source.kind local.',
  );
  expect(messagesOf({ ...pluginSetup(marketplacePlugin), interface: cli })).toContain(
    'Marketplace sources load plugins: set interface.kind to plugin.',
  );
});
