import { evalConfigSchema } from '@malm/eval-contracts';
import { expect, test } from 'vitest';
import { requireDeclaredSource, requireSupportedProfile } from './admission.ts';

const configWith = (source: unknown, target: unknown = { kind: 'cli', command: 'fixture' }) =>
  evalConfigSchema.parse({
    name: 'Fixture evaluation',
    evaluation_id: 'source-kind-admission',
    company: {
      id: 'malm',
      name: 'Malm',
      logo_url: 'https://example.com/logo.svg',
      product: { id: 'fixture', name: 'Fixture' },
    },
    source,
    interface: target,
    env: { FIXTURE_KEY: { kind: 'env', from_env: 'FIXTURE_KEY' } },
    agents: [
      {
        kind: 'claude',
        model: 'claude-sonnet-5-5',
        auth: { kind: 'api-key', key_env: 'FIXTURE_KEY' },
      },
    ],
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'scenario-0',
        prompt: 'Do the fixture task.',
        requirements: [
          {
            id: 'output',
            kind: 'cli',
            match: { any_of: [{ prefix: ['fixture', '--help'] }] },
            expect: { exit_code: 0 },
          },
        ],
      },
    ],
  });

test.each([
  { kind: 'go', module: 'example.com/cli', package: 'example.com/cli', version: 'v1.2.3' },
  { kind: 'cargo', package: 'fixture-cli', version: '1.2.3' },
])('admission refuses a stored $kind source with one stable code', (source) => {
  expect(() => {
    requireSupportedProfile(configWith(source));
  }).toThrow(
    expect.objectContaining({
      status: 400,
      code: 'EXECUTION_PROFILE_UNAVAILABLE',
      message:
        "Go and Cargo sources aren't supported on the local server yet; use npm, PyPI or an uploaded local executable.",
    }),
  );
});

test.each([
  { kind: 'npm', package: 'fixture-cli', version: '1.2.3' },
  { kind: 'local', path: 'fixture' },
])('admission still accepts a $kind source', (source) => {
  expect(() => {
    requireSupportedProfile(configWith(source));
  }).not.toThrow();
});

const plugin = { kind: 'plugin', format: 'claude', commands: ['fixture'] };
const revision = 'a'.repeat(40);
const url = 'https://github.com/example/plugins.git';

test.each([
  { kind: 'git-repository', url, revision },
  {
    kind: 'marketplace',
    marketplace: { kind: 'claude', url, revision },
    plugin: 'fixture',
    version: '1.2.3',
  },
  { kind: 'local', path: 'plugin' },
])('admission accepts a $kind plugin source', (source) => {
  expect(() => {
    requireSupportedProfile(configWith(source, plugin));
  }).not.toThrow();
});

test('admission still refuses a Git source that builds a CLI', () => {
  expect(() => {
    requireSupportedProfile(
      configWith({
        kind: 'git-repository',
        url,
        revision,
        include: ['src'],
        build: { kind: 'node', package_manager: 'npm' },
      }),
    );
  }).toThrow(expect.objectContaining({ code: 'EXECUTION_PROFILE_UNAVAILABLE' }));
});

test('a plugin folder must have uploaded files under its path before submission', () => {
  const config = configWith({ kind: 'local', path: 'plugin' }, plugin);
  const manifest = (paths: string[]) => ({
    schema_version: 1 as const,
    org_id: '20000000-0000-4000-8000-000000000001',
    evaluation_id: '20000000-0000-4000-8000-000000000002',
    revision: 1,
    upload_id: '20000000-0000-4000-8000-000000000003',
    files: paths.map((path) => ({ path, bytes: 1, sha256: 'b'.repeat(64), key: path })),
  });
  expect(() => {
    requireDeclaredSource(config, manifest(['plugin/.claude-plugin/plugin.json']));
  }).not.toThrow();
  for (const paths of [['plugin'], ['plugins/x'], []]) {
    expect(() => {
      requireDeclaredSource(config, manifest(paths));
    }).toThrow(expect.objectContaining({ status: 409, code: 'EVALUATION_SOURCE_INPUT_MISSING' }));
  }
});
