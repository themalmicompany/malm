import { access, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { jsonObjectSchema } from '@malm/contracts';
import { buildCliArtifact } from '../../apps/cli/build.ts';
import { cliPackageSchema } from '../../apps/cli/build.schema.ts';
import { createCli } from '../../apps/cli/src/cli.ts';
import { renderEvalSetupSchema } from '../../apps/cli/tooling/eval-setup-schema.ts';
import { inspectPlugin } from '../../apps/evals/src/preparation/plugins/inspect-plugin.ts';

const root = join(import.meta.dirname, '../..');
const plugin = join(root, 'plugins/malm');
const schemaPath = 'malm-eval-setup/references/eval-config.schema.json';
const stale = 'The Malm plugin is stale. Run pnpm plugin:sync.';

const readTree = async (dir: string) => {
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  const entries = await Promise.all(
    files
      .filter((file) => file.isFile())
      .map(async (file) => {
        const path = join(file.parentPath, file.name);
        return [relative(dir, path), await readFile(path)] as const;
      }),
  );
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
};
const readJson = async (path: string): Promise<unknown> =>
  JSON.parse(await readFile(join(root, path), 'utf8'));
const cliVersion = async () =>
  cliPackageSchema.parse(await readJson('apps/cli/package.json')).version;
const anyString: unknown = expect.any(String);

test('the plugin ships the CLI Skills byte for byte', async () => {
  const { [schemaPath]: schema, ...skills } = await readTree(join(plugin, 'skills'));
  // The CLI build writes the same generated schema into apps/cli/skills.
  const cliSkills = Object.entries(await readTree(join(root, 'apps/cli/skills')));
  expect(skills, stale).toStrictEqual(
    Object.fromEntries(cliSkills.filter(([path]) => path !== schemaPath)),
  );
  expect(schema?.toString('utf8'), stale).toStrictEqual(await renderEvalSetupSchema());
});

test('plugin manifests carry the CLI version and marketplaces point at the plugin', async () => {
  const portable = jsonObjectSchema.parse(await readJson('plugins/malm/plugin.json'));
  const claude = await readJson('plugins/malm/.claude-plugin/plugin.json');
  const codex = await readJson('plugins/malm/.codex-plugin/plugin.json');
  const { $schema, ...identity } = portable;
  expect($schema).toBe('https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  expect(identity).toStrictEqual({
    name: 'malm',
    version: await cliVersion(),
    description: anyString,
    author: { name: 'Malm', url: anyString },
    homepage: anyString,
    repository: anyString,
    license: 'Apache-2.0',
  });
  // The portable manifest owns metadata; the sync writes both compatibility manifests from it.
  expect(claude).toStrictEqual(identity);
  expect(codex).toStrictEqual({ ...identity, skills: './skills/' });
  expect(await readJson('.claude-plugin/marketplace.json')).toMatchObject({
    name: 'malmhq',
    owner: { name: anyString },
    plugins: [{ name: 'malm', source: './plugins/malm' }],
  });
  expect(await readJson('.agents/plugins/marketplace.json')).toMatchObject({
    name: 'malmhq',
    plugins: [{ name: 'malm', source: { source: 'local', path: './plugins/malm' } }],
  });
});

test.each(['claude', 'codex', 'agent-plugins'] as const)(
  'the evaluator reads the %s manifest',
  async (format) => {
    expect(await inspectPlugin(plugin, { kind: 'plugin', format })).toStrictEqual({
      identity: { name: 'malm', version: await cliVersion() },
      format,
      inspection: {
        kind: 'plugin',
        skills: ['malm-cli-management', 'malm-eval-setup', 'malm-evaluation'],
        mcp_servers: [],
        extensions: [],
      },
    });
  },
);

// The npm package is itself a plugin: with several manifests present the format must be explicit.
test.each(['claude', 'codex'] as const)(
  'the evaluator reads the %s manifest shipped in the npm package',
  async (format) => {
    const cli = await mkdtemp(join(tmpdir(), 'malm-package-'));
    directories.push(cli);
    await buildCliArtifact(cli);
    expect(await inspectPlugin(cli, { kind: 'plugin', format })).toStrictEqual({
      identity: { name: 'malm', version: await cliVersion() },
      format,
      inspection: {
        kind: 'plugin',
        skills: ['malm-cli-management', 'malm-eval-setup', 'malm-evaluation'],
        mcp_servers: [],
        extensions: [],
      },
    });
    await expect(inspectPlugin(cli, { kind: 'plugin' })).rejects.toThrow(
      'Plugin format is ambiguous or unknown',
    );
  },
  30_000,
);

// Pull mode installs from the package, so a release needs no source checkout.
test('the npm package bundles the chart and AppArmor files pull mode reads', async () => {
  const cli = await mkdtemp(join(tmpdir(), 'malm-package-'));
  directories.push(cli);
  await buildCliArtifact(cli);
  for (const path of [
    'charts/malm/Chart.yaml',
    'infra/kubernetes/trials/local-k3s-apparmor.Dockerfile',
    'infra/kubernetes/trials/malm-kubernetes-trial-v1',
    'infra/kubernetes/trials/cri-containerd.apparmor.d',
    'infra/kubernetes/trials/malm-buildkit-userns-v1',
  ]) {
    await expect(access(join(cli, path))).resolves.toBeUndefined();
  }
}, 30_000);

test('the npm package manifests match the plugin manifests', async () => {
  expect(await readJson('apps/cli/.claude-plugin/plugin.json')).toStrictEqual(
    await readJson('plugins/malm/.claude-plugin/plugin.json'),
  );
  expect(await readJson('apps/cli/.codex-plugin/plugin.json')).toStrictEqual(
    await readJson('plugins/malm/.codex-plugin/plugin.json'),
  );
});

const stdoutIsTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
const stdinIsTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
const directories: string[] = [];

const restoreTty = () => {
  for (const [stream, descriptor] of [
    [process.stdout, stdoutIsTty],
    [process.stdin, stdinIsTty],
  ] as const) {
    Object.defineProperty(stream, 'isTTY', descriptor ?? { value: false, configurable: true });
  }
};
const mockTty = () => {
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
};

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  restoreTty();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

const runSetup = async (global: string[] = []) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'malm-plugin-')));
  directories.push(directory);
  vi.spyOn(process, 'cwd').mockReturnValue(directory);
  vi.stubGlobal('MALM_CLI_VERSION', '0.0.0-test');
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  mockTty();
  await createCli(join(root, 'apps/cli')).parseAsync([...global, 'eval', 'setup', '--init'], {
    from: 'user',
  });
  return {
    stdout: stdout.mock.calls.map(([chunk]) => String(chunk)).join(''),
    stderr: stderr.mock.calls.map(([chunk]) => String(chunk)).join(''),
  };
};

test('human setup names the plugin and copied Skills as alternatives, once', async () => {
  const result = await runSetup();
  const notice =
    'Use the Malm plugin or these copied Skills, not both; loading both gives the agent duplicate Skills.';
  expect(result.stderr.split(notice)).toHaveLength(2);
  expect(result.stdout).toContain('Local evaluation draft created');
  expect(result.stdout).not.toContain(notice);
});

test('JSON setup keeps the Skills notice out of stdout and stderr', async () => {
  const result = await runSetup(['--json']);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, data: { status: 'draft_created' } });
  expect(result.stdout).not.toContain('Use the Malm plugin or these copied Skills');
  expect(result.stderr).not.toContain('Use the Malm plugin or these copied Skills');
});
