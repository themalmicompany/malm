import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { recipeFor, CANDIDATE_BASE_PATH, PYTHON_CANDIDATE_PATH } from './recipe.ts';
import { filePluginRecipe, npmPluginRecipe } from './plugin-recipe.ts';
import { npmCommandProof, pluginTreeProof, pythonCommandProof } from './package-command.ts';

const npmSource = { kind: 'npm', package: 'semver', version: '7.8.6' } as const;
const recorderSha256 = 'a'.repeat(64);

test('the npm recipe captures facts before tenant code and proves identity in the proof stage', async () => {
  const recipe = await recipeFor({
    source: npmSource,
    command: 'semver',
    context: '/tmp/context',
    recorderSha256,
  });

  // Identity facts are captured in the pack stage before any tenant code runs.
  expect(recipe.sourceRecipe).toContain('sha256sum candidate.tgz > npm-sha256');
  expect(recipe.sourceRecipe).toContain('npm install --global --foreground-scripts');

  // No proof or Malm tool executes inside the candidate stage.
  expect(recipe.sourceRecipe).not.toContain('"/opt/malm-tools/usr/local/bin/node"');
  expect(recipe.sourceRecipe).not.toContain('npmCommandProof');

  // The proof runs in the proof stage, reading the candidate as data at /c.
  expect(recipe.proof?.script).toBe(npmCommandProof);
  expect(recipe.proof?.args).toStrictEqual([
    '/c/usr/local/lib/node_modules',
    'semver',
    '7.8.6',
    'semver',
    '/c/usr/local/bin/.malm-real-semver',
    '/c/opt/malm/npm-package.json',
    '/c',
    '/c/usr/local/bin/semver',
    CANDIDATE_BASE_PATH,
    recorderSha256,
    '/malm-probes/file-0',
  ]);

  // Facts are COPYed last (after the recorder) so tenant code cannot rewrite them.
  expect(recipe.facts).toStrictEqual([
    'COPY --from=pack /pack/npm-package.json /opt/malm/npm-package.json',
    'COPY --from=pack /pack/npm-sha256 /opt/malm/npm-sha256',
  ]);

  // The proof writes file-0; the tarball hash is the remaining file probe (file-1).
  expect(recipe.files).toStrictEqual([{ path: '/opt/malm/npm-sha256', kind: 'cat' }]);
});

test('the python recipe reads distribution metadata as files, never the candidate interpreter', async () => {
  const recipe = await recipeFor({
    source: {
      kind: 'pypi',
      package: 'requests',
      version: '2.32.3',
    } as const,
    command: 'requests',
    context: '/tmp/context',
    recorderSha256,
  });

  expect(recipe.proof?.script).toBe(pythonCommandProof);
  expect(recipe.proof?.args).toStrictEqual([
    '/c/opt/malm/candidate-python/lib',
    'requests',
    '2.32.3',
    'requests',
    '/c/opt/malm/candidate-python/bin',
    '/c',
    PYTHON_CANDIDATE_PATH,
    recorderSha256,
    '/malm-probes/file-0',
  ]);

  // The candidate stage installs the wheel but never runs its interpreter for identity.
  expect(recipe.sourceRecipe).toContain('python -m pip --isolated install');
  expect(recipe.sourceRecipe).not.toContain('verify-python-command');
  expect(recipe.sourceRecipe).not.toContain('python-distribution.json');
  expect(recipe.sourceRecipe).not.toContain('pythonCommandProof');

  // The pip report remains the only file probe after the proof writes file-0.
  expect(recipe.files).toStrictEqual([{ path: '/opt/malm/python-installation.json', kind: 'cat' }]);
});

const localSource = { kind: 'local', path: 'tool' } as const;

test('the local recipe installs the verified executable under the interface command', async () => {
  const recipe = await recipeFor({
    source: localSource,
    command: 'mytool',
    context: '/tmp/context',
    recorderSha256,
    localSourceFile: 'local-source',
    localInterpreter: '/lib/ld-linux-aarch64.so.1',
  });

  expect(recipe.sourceRecipe).toStrictEqual(
    [
      'FROM malm-base AS installed',
      'USER root',
      'RUN ! command -v mytool',
      'COPY local-source /opt/malm/candidate-bin/mytool',
      'RUN chmod 0555 /opt/malm/candidate-bin/mytool',
      'ENV PATH="/opt/malm/candidate-bin:$PATH"',
      'USER malm',
    ].join('\n'),
  );
  // The proof stage reads the installed bytes as data; identity is the sha256sum.
  expect(recipe.files).toStrictEqual([
    { path: '/opt/malm/candidate-bin/.malm-real-mytool', kind: 'sha256sum' },
  ]);
  expect(recipe.dynamicExecutable).toBe('/opt/malm/candidate-bin/.malm-real-mytool');
});

test('the local recipe omits the loader probe for a static executable', async () => {
  const recipe = await recipeFor({
    source: localSource,
    command: 'mytool',
    context: '/tmp/context',
    recorderSha256,
    localSourceFile: 'local-source',
  });
  expect(recipe.dynamicExecutable).toBeUndefined();
});

test('the local recipe refuses when no verified executable was staged', async () => {
  await expect(
    recipeFor({ source: localSource, command: 'mytool', context: '/tmp/context', recorderSha256 }),
  ).rejects.toMatchObject({
    name: 'PreparationPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
  });
});

test('a stdio MCP recipe proves the command at its own path with no recorder', async () => {
  const npm = await recipeFor({
    source: npmSource,
    command: 'semver',
    context: '/tmp/context',
    recorderSha256: undefined,
  });
  expect(npm.proof?.args.slice(4, 5)).toStrictEqual(['/c/usr/local/bin/semver']);
  expect(npm.proof?.args.slice(7, 8)).toStrictEqual(['/c/usr/local/bin/semver']);
  expect(npm.proof?.args.slice(9, 10)).toStrictEqual(['']);
  const pypi = await recipeFor({
    source: { kind: 'pypi', package: 'requests', version: '2.32.3' },
    command: 'requests',
    context: '/tmp/context',
    recorderSha256: undefined,
  });
  expect(pypi.proof?.args.slice(7, 8)).toStrictEqual(['']);
});

test('the npm plugin recipe installs the pinned package at the plugin root and proves it as data', () => {
  const recipe = npmPluginRecipe(npmSource);

  expect(recipe.sourceRecipe).toContain('"npm","pack","--ignore-scripts"');
  expect(recipe.sourceRecipe).toContain('semver@7.8.6');
  expect(recipe.sourceRecipe).toContain('tar -xzf /pack/candidate.tgz -C /opt/malm/plugin');
  expect(recipe.proof).toStrictEqual({
    script: pluginTreeProof,
    args: ['/c', '/c/opt/malm/plugin', 'semver', '7.8.6', '/malm-probes/file-0'],
  });
  expect(recipe.files).toStrictEqual([{ path: '/opt/malm/npm-sha256', kind: 'cat' }]);
  expect(recipe.facts).toStrictEqual(['COPY --from=pack /pack/npm-sha256 /opt/malm/npm-sha256']);
});

test('the npm plugin recipe registers a Codex marketplace from the package manifest', () => {
  const { sourceRecipe } = npmPluginRecipe(npmSource);
  const encoded = /Buffer\.from\(\\"([A-Za-z0-9+/=]+)\\"/u.exec(sourceRecipe)?.[1] ?? '';
  const script = Buffer.from(encoded, 'base64').toString();
  expect(script).toContain('["plugin.json",".codex-plugin/plugin.json"]');
  expect(script).toContain('/opt/malm/.agents/plugins/marketplace.json');
  expect(script).toContain("name: 'malm-evaluation'");
  expect(npmPluginRecipe(npmSource, 'claude').sourceRecipe).not.toContain('marketplace.json');
  expect(npmPluginRecipe(npmSource, 'opencode').sourceRecipe).not.toContain('marketplace');
  const codexFirst = npmPluginRecipe(npmSource, 'codex').sourceRecipe;
  const codexEncoded = /Buffer\.from\(\\"([A-Za-z0-9+/=]+)\\"/u.exec(codexFirst)?.[1] ?? '';
  expect(Buffer.from(codexEncoded, 'base64').toString()).toContain(
    '[".codex-plugin/plugin.json","plugin.json"]',
  );
});

test('the download recipe installs the staged bytes exactly like a local executable', async () => {
  const sha256 = 'a'.repeat(64);
  const download = { kind: 'download', url: 'https://example.test/mytool', sha256 } as const;
  const input = {
    command: 'mytool',
    context: '/tmp/context',
    recorderSha256,
    localSourceFile: 'local-source',
    localInterpreter: '/lib/ld.so',
  };
  const [fromDownload, fromLocal] = await Promise.all([
    recipeFor({ source: download, ...input }),
    recipeFor({ source: localSource, ...input }),
  ]);
  expect(fromDownload).toStrictEqual(fromLocal);
});

test('file plugin recipes snapshot a pinned Git or marketplace commit offline, or copy the staged folder', async () => {
  const runtime = await mkdtemp(join(tmpdir(), 'malm-runtime-'));
  const context = await mkdtemp(join(tmpdir(), 'malm-context-'));
  vi.stubEnv('MALM_EVAL_RUNTIME_DIR', runtime);
  try {
    await mkdir(join(runtime, 'preparation/projects'), { recursive: true });
    await writeFile(join(runtime, 'preparation/projects/snapshot-public-git.mjs'), '');
    const revision = 'a'.repeat(40);
    const url = 'https://github.com/example/plugins.git';
    const shared = {
      facts: ['COPY --from=selected-project /project-sha256 /opt/malm/project-sha256'],
      files: [{ path: '/opt/malm/project-sha256', kind: 'cat' }],
      proof: {
        script: pluginTreeProof,
        args: ['/c', '/c/opt/malm/plugin', '', '', '/malm-probes/file-0'],
      },
    };
    const git = await filePluginRecipe(
      { kind: 'git-repository', url, revision, directory: 'plugins/demo' },
      'claude',
      context,
    );
    expect(git).toMatchObject({ ...shared, git: { url, revision } });
    expect(git.sourceRecipe).toContain(
      `RUN --network=none --mount=from=malm-git,target=/source ["node","/snapshot-public-git.mjs","directory","${revision}","plugins/demo"]`,
    );
    const market = await filePluginRecipe(
      {
        kind: 'marketplace',
        marketplace: { kind: 'claude', url, revision },
        plugin: 'demo',
        version: '1.0.0',
      },
      'claude',
      context,
    );
    expect(market).toMatchObject({ ...shared, git: { url, revision } });
    expect(market.sourceRecipe).toContain(
      `["node","/snapshot-public-git.mjs","marketplace","${revision}","demo","1.0.0"]`,
    );
    const folder = await filePluginRecipe({ kind: 'local', path: 'plugin' }, 'claude', context);
    expect(folder).toMatchObject(shared);
    expect(folder.git).toBeUndefined();
    expect(folder.sourceRecipe).toContain('COPY plugin-folder/files/ /selected/');
    for (const recipe of [git, market, folder]) {
      expect(recipe.sourceRecipe).toContain('cp -R /selected/. /opt/malm/plugin/');
      expect(recipe.sourceRecipe).not.toContain('marketplace.json');
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(runtime, { recursive: true, force: true });
    await rm(context, { recursive: true, force: true });
  }
});
