import { mkdtemp, rm } from 'node:fs/promises';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { buildctlBuildArguments } from './buildctl-command.ts';
import { probeRecipe, removeBuilderScratch, runPreparationBuild } from './probe-build.ts';

const execFile = vi.hoisted(() =>
  vi.fn<
    (
      ...parameters: [
        file: string,
        args: string[],
        options: object,
        done: (e: null, out: string, err: string) => void,
      ]
    ) => void
  >(),
);
vi.mock('node:child_process', () => ({ execFile }));

const digest = `sha256:${'a'.repeat(64)}`;
const candidateDigest = `sha256:${'c'.repeat(64)}`;
const configDigest = `sha256:${'d'.repeat(64)}`;
const revision = 'b'.repeat(40);
const build = {
  address: 'unix:///builder/run/buildkitd.sock',
  platform: 'linux/amd64' as const,
  context: '/work/input',
};
const candidateBuild = {
  ...build,
  target: 'candidate' as const,
  dockerfileDirectory: '/work/recipe',
  base: { directory: '/work/base', digest },
  output: '/work/candidate.tar',
  metadata: '/work/candidate.json',
};

test('the build address must be a Unix socket', () => {
  for (const address of [
    'tcp://127.0.0.1:1234',
    'tcp://[fd00::1]:1234',
    'http://127.0.0.1:1234',
    'unix://relative.sock',
    'docker-container://buildkit',
  ]) {
    expect(() => buildctlBuildArguments({ ...candidateBuild, address })).toThrow(
      'Invalid scoped preparation build arguments.',
    );
  }
  expect(
    buildctlBuildArguments({ ...candidateBuild, address: 'unix:///run/buildkit.sock' }),
  ).toContain('--addr');
});

test('the combined outputs cannot exceed the disk allowance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-disk-'));
  execFile.mockImplementation(
    (...parameters: [string, string[], object, (e: null, out: string, err: string) => void]) => {
      const args = parameters[1];
      const done = parameters[3];
      const metadataFile = args[args.indexOf('--metadata-file') + 1];
      if (args.includes('--metadata-file') && metadataFile !== undefined) {
        writeFileSync(metadataFile, '{}');
      }
      const subcommand = args[1];
      if (subcommand === 'candidate') {
        done(null, `${candidateDigest} ${configDigest} 512\n`, '');
        return;
      }
      // args: [script, 'probes', probesArchive, probesDirectory, archive, budget, files]
      const probesDirectory = args[3];
      if (subcommand === 'probes' && probesDirectory !== undefined) {
        mkdirSync(probesDirectory, { recursive: true });
        writeFileSync(join(probesDirectory, 'verified'), 'verified\n');
        writeFileSync(join(probesDirectory, 'file-0'), 'a'.repeat(600));
        writeFileSync(join(probesDirectory, 'file-1'), 'a'.repeat(600));
        done(null, '', '');
        return;
      }
      const oci = args.find((arg) => arg.startsWith('type=oci'));
      if (oci) {
        writeFileSync(oci.slice(oci.indexOf('dest=') + 'dest='.length), 'x'.repeat(100));
        done(null, '', '');
        return;
      }
      const tar = args.find((arg) => arg.startsWith('type=tar'));
      if (tar) {
        writeFileSync(tar.slice(tar.indexOf('dest=') + 'dest='.length), '');
        done(null, '', '');
        return;
      }
      done(null, '64\n', '');
    },
  );
  try {
    await expect(
      runPreparationBuild({
        build: {
          address: 'unix:///builder/run/buildkitd.sock',
          platform: 'linux/amd64',
          context: '/work/input',
        },
        directory,
        stageBaseScript: '/seal/stage_base.py',
        runtimeBase: {
          archive: '/base.tar.gz',
          digest,
          sha256: 'b'.repeat(64),
          bytes: 42,
          unpackedBytes: 512,
        },
        diskBytes: 1024,
        candidateRecipe: 'FROM malm-base AS candidate',
        probes: {
          command: 'tool',
          workdir: '/workspace',
          files: [
            { path: '/opt/a', kind: 'cat' },
            { path: '/opt/b', kind: 'cat' },
          ],
        },
        timeoutMs: 1000,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'PREPARATION_POD_DISK_ALLOWANCE_EXCEEDED' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  { url: 'https://user@example.com/tool.git', revision },
  { url: 'https://example.com/tool.git?submodules=true', revision },
  { url: 'https://example.com/tool.git', revision: 'HEAD' },
  { url: 'http://github.com/acme/tool.git', revision },
  { url: 'git://github.com/acme/tool.git', revision },
  { url: 'https://github.com/acme/tool.git?token=abc', revision },
  { url: 'https://example.com/acme/tool', revision },
])('rejects unsafe Git input $url $revision', (git) => {
  expect(() => buildctlBuildArguments({ ...candidateBuild, git })).toThrow();
});

test.each([
  { url: 'https://github.com/acme/tool', expected: 'https://github.com/acme/tool.git' },
  { url: 'https://gitlab.com/acme/tool', expected: 'https://gitlab.com/acme/tool.git' },
  { url: 'https://bitbucket.org/acme/tool', expected: 'https://bitbucket.org/acme/tool.git' },
])('accepts provider HTTPS Git URLs without a .git suffix', ({ url, expected }) => {
  const args = buildctlBuildArguments({ ...candidateBuild, git: { url, revision } });
  expect(args).toContain(
    `context:malm-git=${expected}?submodules=false&checksum=${revision}&keep-git-dir=true#${revision}`,
  );
});

test('facts are read as data in the proof stage and readiness runs in its own stage', () => {
  const recipe = probeRecipe('linux/arm64', {
    command: 'tool',
    workdir: '/workspace',
    files: [
      { kind: 'cat', path: '/opt/install.json' },
      { kind: 'sha256sum', path: '/opt/tool' },
    ],
    dynamicExecutable: '/opt/tool',
    readinessArgs: ['--version'],
  });

  // The behaviour stage is declared before the proof stage so the proof stage's
  // mount of it names a stage BuildKit has already seen.
  const behaviourIndex = recipe.indexOf('FROM malm-candidate AS malm-behaviour');
  const probesIndex = recipe.indexOf('FROM malm-tools AS malm-probes');
  expect(behaviourIndex).toBeGreaterThanOrEqual(0);
  expect(probesIndex).toBeGreaterThan(behaviourIndex);
  const behaviourStage = recipe.slice(behaviourIndex, probesIndex);
  const proofStage = recipe.slice(probesIndex);
  expect(proofStage).toContain('FROM malm-tools AS malm-probes\nUSER root');
  expect(proofStage).toContain('--mount=type=bind,from=malm-candidate,target=/c,ro');
  expect(proofStage).toContain('"/c/opt/install.json"');
  expect(proofStage).toContain('"/c/opt/tool"');

  // Readiness, command -v and the loader listing run in the candidate's own stage.
  expect(behaviourStage).toContain('FROM malm-candidate AS malm-behaviour');
  expect(behaviourStage).toContain('command -v');
  expect(behaviourStage).toContain('"/lib/ld-linux-aarch64.so.1","/opt/tool"');
  expect(behaviourStage).toContain('/tmp/malm-readiness');
  // Readiness never runs in the proof stage.
  expect(proofStage).not.toContain('readiness');

  const runs = recipe.split('\n').filter((line) => line.startsWith('RUN '));
  expect(runs.length).toBeGreaterThan(0);
  expect(runs.every((line) => line.startsWith('RUN --network=none '))).toBe(true);
  expect(recipe).toMatch(/FROM scratch AS malm-probe-output\nCOPY --from=malm-probes/u);
});

test('file probes read /c paths as data and no probe runs in a stage FROM the candidate', () => {
  const recipe = probeRecipe('linux/amd64', {
    command: 'tool',
    workdir: '/workspace',
    files: [
      { kind: 'cat', path: '/opt/install.json' },
      { kind: 'sha256sum', path: '/opt/tool' },
    ],
  });
  const probesIndex = recipe.indexOf('FROM malm-tools AS malm-probes');
  const proofStage = recipe.slice(probesIndex);
  // The two file probes read /c<path> with the candidate data mount.
  const probes = proofStage.split('\n').filter((line) => line.includes('"/malm-probes/file-'));
  expect(probes).toHaveLength(2);
  for (const probe of probes) {
    expect(probe).toContain('--mount=type=bind,from=malm-candidate,target=/c,ro');
    expect(probe).toContain('"/usr/local/bin/node"');
  }
  expect(probes[0]).toContain('"/c/opt/install.json"');
  expect(probes[0]).toContain('"/malm-probes/file-0"');
  expect(probes[1]).toContain('"/c/opt/tool"');
  expect(probes[1]).toContain('"/malm-probes/file-1"');
  // No probe runs in a stage FROM the candidate: the candidate's own tools are
  // used only for the behavioural steps (command -v, loader, readiness).
  expect(recipe).not.toContain('FROM malm-candidate AS malm-probes');
});

test('rejects an invalid probe command or working directory', () => {
  const probes = { command: 'tool', workdir: '/workspace' };
  for (const command of ['tool; rm -rf /', 'tool path', '-tool', '']) {
    expect(() => probeRecipe('linux/amd64', { ...probes, command })).toThrow(
      'Invalid candidate probe command or working directory.',
    );
  }
  for (const workdir of ['workspace', '/workspace\n', '/workspace with space']) {
    expect(() => probeRecipe('linux/amd64', { ...probes, workdir })).toThrow(
      'Invalid candidate probe command or working directory.',
    );
  }
});

test("removeBuilderScratch removes only this run's candidate-build and source dirs", async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-scratch-'));
  try {
    mkdirSync(join(directory, 'keep'));
    mkdirSync(join(directory, 'candidate-build-1234'));
    mkdirSync(join(directory, 'source-abcd'));
    writeFileSync(join(directory, 'candidate-build-1234', 'file'), 'x');
    writeFileSync(join(directory, 'source-abcd', 'file'), 'x');
    writeFileSync(join(directory, 'keep', 'file'), 'x');
    removeBuilderScratch(directory);
    expect(readdirSync(directory)).toStrictEqual(['keep']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('removeBuilderScratch unseals and removes a 0o500 layout', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-scratch-'));
  try {
    const entry = join(directory, 'candidate-build-1234');
    const blob = join(entry, 'base/layout/blobs/sha256/blob');
    mkdirSync(join(entry, 'base/layout/blobs/sha256'), { recursive: true });
    writeFileSync(blob, 'x');
    // Seal the layout directories exactly as oci_archive.extract_validated does.
    chmodSync(join(entry, 'base/layout/blobs/sha256'), 0o500);
    chmodSync(join(entry, 'base/layout/blobs'), 0o500);
    chmodSync(join(entry, 'base/layout'), 0o500);
    removeBuilderScratch(directory);
    expect(readdirSync(directory)).toStrictEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
