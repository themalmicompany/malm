import { expect, test } from 'vitest';
import { recipeFor, CANDIDATE_BASE_PATH, PYTHON_CANDIDATE_PATH } from './recipe.ts';
import { npmCommandProof, pythonCommandProof } from './package-command.ts';

const npmSource = { kind: 'npm', package: 'semver', version: '7.8.6' } as const;
const recorderSha256 = 'a'.repeat(64);

test('the npm recipe captures facts before tenant code and proves identity in the proof stage', async () => {
  const recipe = await recipeFor(npmSource, 'semver', '/tmp/context', recorderSha256);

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
  const recipe = await recipeFor(
    {
      kind: 'pypi',
      package: 'requests',
      version: '2.32.3',
    } as const,
    'requests',
    '/tmp/context',
    recorderSha256,
  );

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
  const recipe = await recipeFor(
    localSource,
    'mytool',
    '/tmp/context',
    recorderSha256,
    'local-source',
    '/lib/ld-linux-aarch64.so.1',
  );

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
  const recipe = await recipeFor(
    localSource,
    'mytool',
    '/tmp/context',
    recorderSha256,
    'local-source',
  );
  expect(recipe.dynamicExecutable).toBeUndefined();
});

test('the local recipe refuses when no verified executable was staged', async () => {
  await expect(
    recipeFor(localSource, 'mytool', '/tmp/context', recorderSha256),
  ).rejects.toMatchObject({
    name: 'PreparationPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
  });
});
