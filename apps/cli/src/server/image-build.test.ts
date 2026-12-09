import { execFile, execFileSync } from 'node:child_process';
import {
  cp,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const scripts = 'apps/api/scripts';
const builder = `${scripts}/build-local-artifacts.sh`;
const controller = `${scripts}/build-controller-image.sh`;
const dockerfile = `${scripts}/local-artifacts.Dockerfile`;
const helperPath = 'apps/evals/src/preparation/docker/pods/helper';
const catalogPath = 'apps/evals/src/catalog with spaces.json';
const catalogAlias = 'apps/evals/src/catalog.ts';
const packagedCatalog = 'eval-artifact/dist/eval-runtime/preparation/runtime/runtime-images.json';
const exec = promisify(execFile);
let checkout: string;

const fixture = async (path: string, contents: string) => {
  await mkdir(join(checkout, dirname(path)), { recursive: true });
  await writeFile(join(checkout, path), contents);
};

const git = (...args: string[]) => execFileSync('git', args, { cwd: checkout, stdio: 'pipe' });

const catalog = (hash: string) =>
  JSON.stringify({
    schema_version: 1,
    platform: 'linux/arm64',
    recipe_sha256: hash,
    images: [
      {
        kind: 'agent',
        installations: ['codex@1.2.3'],
        reference: `malm-eval-runtime:${hash}`,
        image_id: `sha256:${hash}`,
        unpacked_bytes: 10,
        image_bytes: 5,
        archive: { key: `runtime-images/objects/${hash}.tar.gz`, sha256: hash, bytes: 3 },
      },
    ],
  });

beforeEach(async () => {
  checkout = await realpath(await mkdtemp(join(tmpdir(), 'malm image build ')));
  await mkdir(join(checkout, scripts), { recursive: true });
  await mkdir(join(checkout, 'bin'));
  for (const script of [builder, controller, dockerfile]) {
    await cp(join(import.meta.dirname, '../../../..', script), join(checkout, script));
  }
  await fixture('apps/api/src/main.ts', 'public source');
  await fixture('apps/api/src/replaced.ts', 'tracked source replaced by a directory');
  await fixture('apps/api/migrations-next/0001_init.sql', 'migration');
  await fixture(`${helperPath}/main.go`, 'helper source');
  await fixture('apps/api/src/.env.local', 'synthetic tracked credential');
  await fixture(catalogPath, catalog('a'.repeat(64)));
  await fixture('packages/example/package.json', '{"name":"@malm/example"}');
  await fixture('packages/example/src/nested/index.ts', 'public package');
  git('init', '-q');
  git('add', '-f', '--', 'apps', 'packages');
  await rm(join(checkout, 'apps/api/src/replaced.ts'));
  await fixture('apps/api/src/replaced.ts/private.ts', 'synthetic untracked directory child');
  await fixture('apps/api/src/private.ts', 'synthetic untracked source');
  await fixture('apps/api/migrations-next/0002_private.sql', 'synthetic untracked migration');
  await fixture(`${helperPath}/private.go`, 'synthetic untracked helper file');
  await symlink('private.ts', join(checkout, 'apps/api/src/linked.ts'));
  git('add', '--', 'apps/api/src/linked.ts');
  const runtimeDockerfile = await readFile(
    join(import.meta.dirname, '../../../../infra/kubernetes/trials/runtime/Dockerfile'),
    'utf8',
  );
  const gitImage = runtimeDockerfile.match(
    /^FROM (mirror\.gcr\.io\/library\/golang:[^@\s]+@sha256:[a-f0-9]{64}) AS helper$/mu,
  )?.[1];
  expect.assert(gitImage !== undefined);
  for (const tool of ['git', 'pnpm']) {
    await writeFile(join(checkout, 'bin', tool), '#!/bin/bash\nexit 99\n', { mode: 0o755 });
  }
  await writeFile(
    join(checkout, 'bin/docker'),
    `#!/bin/bash
set -euo pipefail
case "$1" in
  run)
    test "$2 $3 $4 $5 $6" = "--rm --interactive --network none ${gitImage}"
    # The stub uses Git from the fixture runner to stand in for Git in the image.
    PATH=\${PATH#*:}
    scratch=$(mktemp -d)
    trap 'rm -rf -- "$scratch"' EXIT
    cat > "$scratch/index.tar"
    cp -- "$scratch/index.tar" "index-\${RUN_ID:-default}.tar"
    tar -tf "$scratch/index.tar" >> "index-inputs-\${RUN_ID:-default}"
    printf '\\n' >> "index-inputs-\${RUN_ID:-default}"
    cd "$scratch"
    unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
    TMPDIR="$scratch" "\${@:7}" < index.tar
    exit ;;
esac
printf '%s\\t' "$@" >> docker.calls
printf '\\n' >> docker.calls
if [ "$1" = buildx ]; then
  cat > "context-\${RUN_ID:-default}.tar"
  export_dir=$(mktemp -d)
  trap 'rm -rf -- "$export_dir"' EXIT
  umask 022
  case "$6" in
    api)
      mkdir -p "$export_dir/api-artifact/dist"
      echo api > "$export_dir/api-artifact/dist/main.js"
      ;;
    controller)
      mkdir -p "$export_dir"/{controller,eval}-artifact/dist "$export_dir/eval-artifact/helper"
      echo controller > "$export_dir/controller-artifact/dist/main.js"
      echo helper > "$export_dir/eval-artifact/helper/main.go"
      printf '%s\\n' ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff > "$export_dir/eval-artifact/build-manifest.sha256"
      echo executable > "$export_dir/eval-artifact/helper/launcher"
      chmod 751 "$export_dir/eval-artifact/helper/launcher"
      for arg in "$@"; do
        case "$arg" in
          id=runtime-images,src=*)
            mkdir -p "$export_dir/${dirname(packagedCatalog)}"
            cp -- "\${arg#id=runtime-images,src=}" "$export_dir/${packagedCatalog}" ;;
        esac
      done
      ;;
    *) exit 2 ;;
  esac
  if [ "\${RUN_ID:-}" = race ]; then mkdir race-output; fi
  tar -cf - -C "$export_dir" .
  if [ "\${RUN_ID:-}" = failed ]; then
    exit 1
  fi
elif [ "$1" = build ]; then
  context=\${@: -1}
  case "$context" in
    */.local/eval-artifact) test -s "$context/helper/main.go" ;;
    *)
      test -s "$context/.local/controller-artifact/dist/main.js"
      test -s "$context/.local/eval-artifact/helper/main.go" ;;
  esac
fi
`,
    { mode: 0o755 },
  );
});

afterEach(async () => {
  await rm(checkout, { recursive: true, force: true });
});

const runScript = (args: string[], runId = 'default') =>
  exec('/bin/bash', ['-c', 'umask 077; exec bash "$@"', '--', ...args], {
    cwd: checkout,
    env: {
      ...process.env,
      PATH: `${join(checkout, 'bin')}:${process.env['PATH'] ?? ''}`,
      RUN_ID: runId,
    },
  });

const dockerCalls = async () =>
  (await readFile(join(checkout, 'docker.calls'), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => line.trimEnd().split('\t'));

const artifactBuild = (target: string) => [
  'buildx',
  'build',
  '--file',
  dockerfile,
  '--target',
  target,
  '--output',
  'type=tar,dest=-',
];

const xattrAvailable = (() => {
  try {
    execFileSync('sh', ['-c', 'command -v xattr'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const inputFiles = (runId = 'default') =>
  execFileSync('tar', ['-tf', `context-${runId}.tar`], { cwd: checkout, encoding: 'utf8' })
    .trimEnd()
    .split('\n');

const indexArchives = async (runId = 'default') =>
  (await readFile(join(checkout, `index-inputs-${runId}`), 'utf8'))
    .trimEnd()
    .split('\n\n')
    .map((archive) => archive.split('\n'));

test.each(['normal', 'split'])('exports API inputs from a %s index', async (index) => {
  git('update-index', index === 'split' ? '--split-index' : '--no-split-index');
  await fixture(`.git/sharedindex.${'f'.repeat(40)}`, 'unreferenced fixture');
  const indexInputs = [['index']];
  if (index === 'split') {
    const sharedIndex = git('rev-parse', '--shared-index-path').toString().trim();
    expect(sharedIndex).toMatch(/sharedindex\.[0-9a-f]{40}$/u);
    indexInputs.push(['index', basename(sharedIndex)]);
    await fixture('.git/sharedindex.invalid', 'synthetic private data');
    await mkdir(join(checkout, '.git', `sharedindex.${'a'.repeat(40)}`));
    await symlink('config', join(checkout, '.git', `sharedindex.${'b'.repeat(40)}`));
  }
  await fixture('.local/api-artifact/stale', 'old build');
  await runScript([builder, 'api', 'api-output']);
  expect(await indexArchives()).toStrictEqual(indexInputs);
  expect(await dockerCalls()).toStrictEqual([[...artifactBuild('api'), '-']]);
  expect(await readFile(join(checkout, 'api-output/api-artifact/dist/main.js'), 'utf8')).toBe(
    'api\n',
  );
  expect(await readFile(join(checkout, '.local/api-artifact/stale'), 'utf8')).toBe('old build');
  expect(inputFiles()).toStrictEqual([
    'apps/api/migrations-next/0001_init.sql',
    dockerfile,
    'apps/api/src/main.ts',
    `${helperPath}/main.go`,
    'packages/example/package.json',
    'packages/example/src/nested/index.ts',
  ]);
});

test.skipIf(!xattrAvailable)(
  'archives inputs and the index without macOS extended attributes',
  async () => {
    git('update-index', '--no-split-index');
    for (const path of ['.git/index', 'apps/api/src/main.ts']) {
      execFileSync('xattr', ['-w', 'com.malm.test', 'value', join(checkout, path)]);
      expect(
        execFileSync('xattr', ['-p', 'com.malm.test', join(checkout, path)], { encoding: 'utf8' }),
      ).toBe('value\n');
    }
    await runScript([builder, 'api', 'api-output']);
    for (const archive of ['index-default.tar', 'context-default.tar']) {
      expect(await readFile(join(checkout, archive), 'latin1')).not.toContain('LIBARCHIVE.xattr.');
    }
  },
);

test('stops after the index-only probe when the referenced shared index is missing', async () => {
  git('update-index', '--split-index');
  const sharedIndex = git('rev-parse', '--shared-index-path').toString().trim();
  await rm(join(checkout, sharedIndex));
  const expectedStderr: unknown = expect.stringContaining(
    `expected a regular shared index at ${sharedIndex}`,
  );
  await expect(runScript([builder, 'api', 'api-output'])).rejects.toMatchObject({
    stderr: expectedStderr,
  });
  expect(await indexArchives()).toStrictEqual([['index']]);
  expect(await readdir(checkout)).not.toContain('docker.calls');
});

test('explains how to retry when a staging directory already exists', async () => {
  await fixture('api-output.building/marker', 'existing build');
  const expectedStderr: unknown = expect.stringContaining(
    'api-output.building. If no build is using it, remove it and retry.',
  );
  await expect(runScript([builder, 'api', 'api-output'])).rejects.toMatchObject({
    stderr: expectedStderr,
  });
  expect(await readFile(join(checkout, 'api-output.building/marker'), 'utf8')).toBe(
    'existing build',
  );
});

test('refuses to publish over an output directory created during the build', async () => {
  const expectedStderr: unknown = expect.stringContaining(
    'error: artifact directory already exists: race-output',
  );
  await expect(runScript([builder, 'api', 'race-output'], 'race')).rejects.toMatchObject({
    stderr: expectedStderr,
  });
  expect(await readdir(join(checkout, 'race-output'))).toStrictEqual([]);
  expect(await readdir(checkout)).not.toContain('race-output.building');
});

test('rejects Git metadata that points at another checkout', async () => {
  await rename(join(checkout, '.git'), join(checkout, 'foreign-metadata'));
  await fixture('foreign-metadata/gitdir', '../foreign-checkout/.git\n');
  await fixture('foreign-checkout/.git', 'gitdir: ../foreign-metadata\n');
  await fixture('.git', 'gitdir: foreign-metadata\n');
  const expectedStderr: unknown = expect.stringContaining(
    'Malm Git checkout with a populated index',
  );
  await expect(runScript([builder, 'api', 'api-output'])).rejects.toMatchObject({
    stderr: expectedStderr,
  });
  expect(await readdir(checkout)).not.toContain('context-default.tar');
});

test('isolates controller contexts, preserves exported modes and passes the catalog only as a secret', async () => {
  const output = join(checkout, 'controller output');
  const next = join(checkout, 'controller next');
  await mkdir(output);
  await mkdir(next);
  await link(join(checkout, catalogPath), join(checkout, catalogAlias));
  git('add', '--', catalogAlias);
  git('update-index', '--split-index');
  await rename(join(checkout, '.git'), join(checkout, 'git-metadata'));
  await fixture('git-metadata/gitdir', `${join(checkout, '.git')}\n`);
  await fixture('.git', 'gitdir: git-metadata\n');
  await fixture('.local/eval-artifact/mounted', 'stable mount');
  const args = [controller, '--image', 'malm/controller:test', '--platform', 'linux/arm64'];
  await runScript([...args, '--artifact-dir', output, '--runtime-images', catalogPath], 'first');
  expect(await dockerCalls()).toStrictEqual([
    ['version', '--format', '{{.Server.Version}}'],
    [
      ...artifactBuild('controller'),
      '--build-arg',
      'WITH_RUNTIME_IMAGES=1',
      '--secret',
      `id=runtime-images,src=${join(checkout, catalogPath)}`,
      '--no-cache-filter',
      'controller-build',
      '-',
    ],
    [
      'build',
      '--platform',
      'linux/arm64',
      '--build-arg',
      `MALM_EVAL_RELEASE_SHA256=${'f'.repeat(64)}`,
      '--file',
      join(checkout, 'infra/kubernetes/trials/runtime/Dockerfile'),
      '--tag',
      'malm/eval/compute:dev',
      join(output, '.local/eval-artifact'),
    ],
    [
      'build',
      '--platform',
      'linux/arm64',
      '--build-arg',
      'COMPUTE_IMAGE=malm/eval/compute:dev',
      '--file',
      join(checkout, 'apps/api/controller.Dockerfile'),
      '--tag',
      'malm/controller:test',
      output,
    ],
  ]);
  expect(inputFiles('first')).not.toContain(catalogPath);
  expect(inputFiles('first')).not.toContain(catalogAlias);
  expect(await readFile(join(output, '.local', packagedCatalog), 'utf8')).toBe(
    catalog('a'.repeat(64)),
  );
  const helper = join(output, '.local/eval-artifact/helper');
  expect(await readFile(join(helper, 'main.go'), 'utf8')).toBe('helper\n');
  expect((await stat(helper)).mode & 0o777).toBe(0o755);
  expect((await stat(join(helper, 'main.go'))).mode & 0o777).toBe(0o644);
  expect((await stat(join(helper, 'launcher'))).mode & 0o777).toBe(0o751);

  await fixture(catalogPath, catalog('b'.repeat(64)));
  await runScript([...args, '--artifact-dir', next, '--runtime-images', catalogPath], 'second');
  expect(inputFiles('second')).not.toContain(catalogPath);
  expect(inputFiles('second')).not.toContain(catalogAlias);
  expect(await readFile(join(next, '.local', packagedCatalog), 'utf8')).toBe(
    catalog('b'.repeat(64)),
  );
  expect(await readFile(join(output, '.local', packagedCatalog), 'utf8')).toBe(
    catalog('a'.repeat(64)),
  );
  expect(await readFile(join(checkout, '.local/eval-artifact/mounted'), 'utf8')).toBe(
    'stable mount',
  );
});

test('a failed export and two builds with the same destination cannot replace a complete group', async () => {
  await expect(runScript([builder, 'controller', 'failed-output'], 'failed')).rejects.toThrow();
  expect(await readdir(checkout)).not.toContain('failed-output');
  expect(await readdir(checkout)).not.toContain('failed-output.building');

  // Start the second build only once the first holds the staging lock (or has already finished).
  const first = runScript([builder, 'controller', 'complete-output'], 'one');
  await Promise.race([
    vi.waitFor(() => stat(join(checkout, 'complete-output.building')), { timeout: 10_000 }),
    first.catch(() => undefined),
  ]);
  const results = await Promise.allSettled([
    first,
    runScript([builder, 'controller', 'complete-output'], 'two'),
  ]);
  expect(
    results.map((result) => (result.status === 'fulfilled' ? 'fulfilled' : String(result.reason))),
  ).toStrictEqual(['fulfilled', expect.stringContaining('error: ')]);
  expect((await readdir(join(checkout, 'complete-output'))).sort()).toStrictEqual([
    'controller-artifact',
    'eval-artifact',
  ]);
  expect(await readdir(join(checkout, 'complete-output/eval-artifact/dist'))).toStrictEqual([]);
});
