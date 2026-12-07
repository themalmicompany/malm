import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { buildctlBuildArguments } from './buildctl-command.ts';
import {
  handleTerminationSignal,
  probeRecipe,
  removeBuilderScratch,
  runPreparationBuild,
} from './probe-build.ts';

const execFile = vi.hoisted(() => vi.fn());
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

test('the OCI solve uses the runtime base and pinned Git source', () => {
  const args = buildctlBuildArguments({
    ...candidateBuild,
    git: { url: 'https://github.com/acme/tool/', revision },
  });
  expect(args).toContain('malm-base=/work/base');
  expect(args).toContain(`context:malm-base=oci-layout://malm-base@${digest}`);
  expect(args).toContain(
    `context:malm-git=https://github.com/acme/tool.git?submodules=false&checksum=${revision}&keep-git-dir=true#${revision}`,
  );
  expect(args.filter((arg) => arg === '--output')).toHaveLength(1);
  expect(args.at(-1)).toBe('type=oci,oci-mediatypes=true,dest=/work/candidate.tar');
  expect(buildctlBuildArguments(candidateBuild)).toContain('unix:///builder/run/buildkitd.sock');
});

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

test('both solves use the sealed layouts and budget for their respective exports', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-probes-'));
  execFile.mockImplementation(
    (
      _file,
      args: string[],
      _options,
      done: (error: null, stdout: string, stderr: string) => void,
    ) => {
      const metadata = args[args.indexOf('--metadata-file') + 1];
      if (args.includes('--metadata-file') && metadata) {
        writeFileSync(metadata, '{}');
      }
      const probeExport = args.find((arg) => arg.startsWith('type=tar,dest='));
      if (probeExport) {
        const localContext = args.find((arg) => arg.startsWith('context='));
        expect(localContext).toBeDefined();
        expect(readdirSync(localContext?.slice('context='.length) ?? '')).toStrictEqual([]);
        writeFileSync(probeExport.slice('type=tar,dest='.length), '');
      }
      const ociExport = args.find((arg) => arg.startsWith('type=oci'));
      if (ociExport) {
        writeFileSync(ociExport.slice(ociExport.indexOf('dest=') + 'dest='.length), '');
      }
      done(null, args[1] === 'candidate' ? `${candidateDigest} ${configDigest} 512\n` : '64\n', '');
    },
  );
  try {
    const result = await runPreparationBuild({
      build,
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
      probes: { command: 'tool', workdir: '/workspace' },
      timeoutMs: 1000,
      signal: new AbortController().signal,
    });
    expect(result).toStrictEqual({
      directory: result.directory,
      archive: join(result.directory, 'candidate.tar'),
      probesDirectory: join(result.directory, 'probes'),
      digest: candidateDigest,
      configDigest,
    });
    expect(execFile).toHaveBeenCalledTimes(5);
    expect(execFile.mock.calls[0]?.[1]).toContain(join(result.directory, 'base'));
    expect(execFile.mock.calls[1]?.[1]).toStrictEqual(
      expect.arrayContaining([
        '960',
        `malm-base=${join(result.directory, 'base/layout')}`,
        `type=oci,oci-mediatypes=true,dest=${result.archive}`,
      ]),
    );
    expect(execFile.mock.calls[2]?.[1]).toContain(result.archive);
    const probeArgs: unknown = execFile.mock.calls[3]?.[1];
    expect(probeArgs).toStrictEqual(
      expect.arrayContaining([
        '512',
        '--no-cache',
        `context=${join(result.directory, 'probe-context')}`,
        `dockerfile=${join(result.directory, 'probe-recipe')}`,
        `context:malm-candidate=oci-layout://malm-candidate@${candidateDigest}`,
        `context:malm-tools=oci-layout://malm-tools@${digest}`,
        `type=tar,dest=${join(result.directory, 'probes.tar')}`,
      ]),
    );
    expect(JSON.stringify(probeArgs)).not.toMatch(/malm-git|context=\/work\/input/u);
    expect(execFile.mock.calls[4]?.[1]).toStrictEqual([
      '/seal/stage_base.py',
      'probes',
      join(result.directory, 'probes.tar'),
      result.probesDirectory,
      result.archive,
      '1024',
      '0',
    ]);
    expect(await readdir(result.directory)).toStrictEqual(['candidate.tar']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the combined outputs cannot exceed the disk allowance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-disk-'));
  execFile.mockImplementation(
    (_file, args: string[], _options, done: (e: null, out: string, err: string) => void) => {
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

test('a remote MCP candidate has no command to probe', () => {
  const recipe = probeRecipe('linux/amd64', { workdir: '/workspace' });
  expect(recipe).not.toContain('command -v');
  expect(recipe).not.toContain('readiness');
  expect(recipe).toContain('/tmp/malm-behaviour-ok');
  expect(recipe).toMatch(/FROM scratch AS malm-probe-output\nCOPY --from=malm-probes/u);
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

test('the npm proof runs in the proof stage and writes file-0 before the file probes', () => {
  const recipe = probeRecipe('linux/amd64', {
    command: 'tool',
    workdir: '/workspace',
    proof: {
      script: 'console.log("proof")',
      args: [
        '/c/usr/local/lib/node_modules',
        'pkg',
        '1.0.0',
        'tool',
        '/c/usr/local/bin/tool',
        '/c/opt/malm/npm-package.json',
        '/c',
        '/malm-probes/file-0',
      ],
    },
    files: [{ kind: 'cat', path: '/opt/malm/npm-sha256' }],
  });
  const probesIndex = recipe.indexOf('FROM malm-tools AS malm-probes');
  const proofStage = recipe.slice(probesIndex);
  expect(proofStage).toContain('FROM malm-tools AS malm-probes');
  expect(proofStage).toContain('"/c/usr/local/lib/node_modules"');
  // The proof writes file-0; the single file probe is indexed file-1.
  expect(proofStage).toContain('"/malm-probes/file-1"');
  expect(proofStage).toContain('"/c/opt/malm/npm-sha256"');
});

/** Stages the given target transitively reaches via FROM, COPY --from and RUN --mount=from. */
const reachedStages = (recipe: string, target: string): Set<string> => {
  const declared = new Set<string>();
  const deps = new Map<string, Set<string>>();
  const addEdge = (stage: string, dep: string) => {
    const set = deps.get(stage) ?? new Set<string>();
    set.add(dep);
    deps.set(stage, set);
  };
  for (const line of recipe.split('\n')) {
    const name = /\bAS\s+([A-Za-z0-9._-]+)/u.exec(line)?.[1];
    if (name) {
      declared.add(name);
    }
  }
  let current: string | undefined;
  for (const line of recipe.split('\n')) {
    const from = /^FROM\s+(\S+)(?:\s+AS\s+([A-Za-z0-9._-]+))?/u.exec(line);
    if (from) {
      const base = from[1];
      const name = from[2];
      current = name ?? base;
      if (name && base && declared.has(base)) {
        addEdge(name, base);
      }
      continue;
    }
    if (!current) {
      continue;
    }
    for (const match of line.matchAll(/from=([A-Za-z0-9._-]+)/gu)) {
      const dep = match[1];
      if (dep) {
        addEdge(current, dep);
      }
    }
  }
  const reached = new Set<string>();
  const visit = (stage: string) => {
    if (reached.has(stage)) {
      return;
    }
    reached.add(stage);
    for (const dep of deps.get(stage) ?? []) {
      visit(dep);
    }
  };
  visit(target);
  return reached;
};

test('the output target transitively reaches malm-behaviour', () => {
  const recipe = probeRecipe('linux/amd64', {
    command: 'tool',
    workdir: '/workspace',
    readinessArgs: ['--version'],
  });
  const reached = reachedStages(recipe, 'malm-probe-output');
  expect(reached).toContain('malm-behaviour');
  expect(reached).toContain('malm-probes');
  // The behaviour stage writes its marker after its checks; the proof stage
  // depends on it and asserts the marker exists.
  expect(recipe).toContain('--mount=type=bind,from=malm-behaviour,target=/behaviour,ro');
  expect(recipe).toContain('/tmp/malm-behaviour-ok');
});

/**
 * Return every invalid stage-name reference in a probe recipe: a reference to a
 * name that is neither a declared stage (`FROM ... AS <name>`) nor a known
 * external context, or a reference to a stage whose `FROM` line does not precede
 * the referencing stage's own `FROM` line (a forward or self reference).
 */
const stageReferenceErrors = (recipe: string): string[] => {
  const errors: string[] = [];
  const lines = recipe.split('\n');
  // External contexts the recipe may reference but never declares itself.
  const knownContexts = new Set(['malm-candidate', 'malm-tools', 'scratch']);
  // Stage name -> the index of its `FROM ... AS <name>` line (AS only on FROM).
  const stageFrom = new Map<string, number>();
  lines.forEach((line, index) => {
    const name = /^FROM\s+\S+(?:\s+AS\s+([A-Za-z0-9._-]+))?/u.exec(line)?.[1];
    if (name) {
      stageFrom.set(name, index);
    }
  });
  let currentFrom = -1;
  const check = (line: string, ref: string) => {
    if (knownContexts.has(ref)) {
      return;
    }
    const refFrom = stageFrom.get(ref);
    if (refFrom === undefined) {
      errors.push(`reference to unknown stage ${ref}: ${line}`);
      return;
    }
    if (!(refFrom < currentFrom)) {
      errors.push(`stage ${ref} referenced before its FROM line: ${line}`);
    }
  };
  for (const [index, line] of lines.entries()) {
    if (/^FROM\s/u.test(line)) {
      currentFrom = index;
    }
    for (const match of line.matchAll(/\bfrom=([A-Za-z0-9._-]+)/gu)) {
      if (match[1] !== undefined) {
        check(line, match[1]);
      }
    }
    for (const match of line.matchAll(/COPY\s+--from=([A-Za-z0-9._-]+)/gu)) {
      if (match[1] !== undefined) {
        check(line, match[1]);
      }
    }
  }
  return errors;
};

test('every stage reference names a known stage whose FROM precedes the referencing stage', () => {
  const recipe = probeRecipe('linux/amd64', {
    command: 'tool',
    workdir: '/workspace',
    proof: { script: 'console.log("proof")', args: [] },
    files: [{ kind: 'cat', path: '/opt/a' }],
    dynamicExecutable: '/opt/tool',
    readinessArgs: ['--version'],
  });
  expect(stageReferenceErrors(recipe)).toStrictEqual([]);
});

test('rejects a stage reference to an unknown name', () => {
  const recipe = [
    'FROM malm-base AS malm-behaviour',
    'RUN --network=none --mount=type=bind,from=malm-unknown,target=/x,ro true',
    'FROM malm-tools AS malm-probes',
    'FROM scratch AS malm-probe-output',
    'COPY --from=malm-probes /malm-probes/ /',
  ].join('\n');
  expect(stageReferenceErrors(recipe).join('\n')).toContain(
    'reference to unknown stage malm-unknown',
  );
});

test('rejects a stage reference whose FROM does not precede the referencing stage', () => {
  const recipe = [
    'FROM malm-base AS malm-behaviour',
    'RUN --network=none --mount=type=bind,from=malm-probes,target=/x,ro true',
    'FROM malm-tools AS malm-probes',
  ].join('\n');
  expect(stageReferenceErrors(recipe).join('\n')).toContain(
    'stage malm-probes referenced before its FROM line',
  );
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

test('the termination handler still exits with the signal code when cleanup throws', () => {
  const abort = vi.fn();
  const cleanup = vi.fn(() => {
    throw new Error('EACCES: permission denied');
  });
  const exit = vi.fn<(code: number) => void>();
  handleTerminationSignal(143, abort, cleanup, exit);
  expect(abort).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledWith(143);
});
