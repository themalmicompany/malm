import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';
import { npmCommandProof, pythonCommandProof } from './package-command.ts';
import { CANDIDATE_BASE_PATH, PYTHON_CANDIDATE_PATH } from './recipe.ts';

const recorder = '#!/usr/bin/env node\n// Malm cli recorder\n';
const recorderSha256 = createHash('sha256').update(recorder).digest('hex');

/**
 * Run a proof script and return the subprocess stderr (empty on success). The
 * stderr contains only the proof's own failure, so assertions on it are not
 * confused by the script source echoed in execFileSync's `Command failed` message.
 */
const proofStderr = (proof: string, args: string[]): string => {
  try {
    execFileSync(process.execPath, ['-e', proof, '--', ...args], { stdio: 'pipe' });
    return '';
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'stderr' in error) {
      return String(error.stderr);
    }
    return String(error);
  }
};

/**
 * Apply the same wrap the CLI recorder performs in the candidate stage: rename
 * the real command to `.malm-real-<command>` and put the recorder script in its
 * place, executable (the recorder chmods it 755).
 */
const wrap = async (binDir: string, command: string) => {
  await rename(join(binDir, command), join(binDir, `.malm-real-${command}`));
  await writeFile(join(binDir, command), recorder);
  await chmod(join(binDir, command), 0o755);
};

test('npm verifies the recorder-wrapped command and fails closed on a link escaping /c', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-npm-proof-')));
  try {
    const root = join(c, 'usr/local/lib/node_modules');
    const packageDirectory = join(root, 'scope/pkg');
    await mkdir(packageDirectory, { recursive: true });
    const main = join(packageDirectory, 'main.js');
    await writeFile(main, '');
    await writeFile(
      join(packageDirectory, 'package.json'),
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    const bin = join(c, 'usr/local/bin');
    await mkdir(bin, { recursive: true });
    const executable = join(bin, 'cli');
    await symlink(relative(bin, main), executable);
    await wrap(bin, 'cli');
    const packed = join(c, 'opt/malm/npm-package.json');
    await mkdir(join(c, 'opt/malm'), { recursive: true });
    await writeFile(
      packed,
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    const output = join(c, 'out.json');
    const run = (args: string[]) =>
      execFileSync(process.execPath, ['-e', npmCommandProof, '--', ...args], { stdio: 'pipe' });

    // The proof reads the moved binary at `.malm-real-cli` and the wrapped path.
    run([
      root,
      'scope/pkg',
      '1.2.3',
      'cli',
      join(bin, '.malm-real-cli'),
      packed,
      c,
      executable,
      CANDIDATE_BASE_PATH,
      recorderSha256,
      output,
    ]);
    expect(JSON.parse(await readFile(output, 'utf8'))).toStrictEqual({
      name: 'scope/pkg',
      version: '1.2.3',
    });

    // The wrapped path must still hash to the recorder Malm ships.
    expect(() =>
      run([
        root,
        'scope/pkg',
        '1.2.3',
        'cli',
        join(bin, '.malm-real-cli'),
        packed,
        c,
        executable,
        CANDIDATE_BASE_PATH,
        'f'.repeat(64),
        output,
      ]),
    ).toThrow('not wrapped by the Malm recorder');

    // A moved binary that resolves outside /c fails closed.
    await rm(join(bin, '.malm-real-cli'));
    await symlink('/etc/passwd', join(bin, '.malm-real-cli'));
    expect(() =>
      run([
        root,
        'scope/pkg',
        '1.2.3',
        'cli',
        join(bin, '.malm-real-cli'),
        packed,
        c,
        executable,
        CANDIDATE_BASE_PATH,
        recorderSha256,
        output,
      ]),
    ).toThrow('outside the candidate');

    // A different installed version is refused.
    await rm(join(bin, '.malm-real-cli'));
    await symlink(relative(bin, main), join(bin, '.malm-real-cli'));
    expect(() =>
      run([
        root,
        'scope/pkg',
        '2.0.0',
        'cli',
        join(bin, '.malm-real-cli'),
        packed,
        c,
        executable,
        CANDIDATE_BASE_PATH,
        recorderSha256,
        output,
      ]),
    ).toThrow('identity differs');
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});

test('python reads METADATA/RECORD/entry_points as files and refuses a forged command', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-python-proof-')));
  try {
    const libRoot = join(c, 'opt/malm/candidate-python/lib');
    const sitePackages = join(libRoot, 'python3.11/site-packages');
    const distInfo = join(sitePackages, 'fixture-1.2.3.dist-info');
    const binDir = join(c, 'opt/malm/candidate-python/bin');
    await mkdir(distInfo, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const command = join(binDir, 'cli');
    const bytes = 'candidate command';
    const digest = createHash('sha256').update(bytes).digest('base64url');
    await writeFile(command, bytes);
    await wrap(binDir, 'cli');
    await writeFile(
      join(distInfo, 'METADATA'),
      'Metadata-Version: 2.1\nName: fixture\nVersion: 1.2.3\n',
    );
    await writeFile(
      join(distInfo, 'entry_points.txt'),
      '[console_scripts]\ncli = fixture.cli:main\n',
    );
    const output = join(c, 'out.json');
    const run = () =>
      execFileSync(
        process.execPath,
        [
          '-e',
          pythonCommandProof,
          '--',
          libRoot,
          'fixture',
          '1.2.3',
          'cli',
          binDir,
          c,
          PYTHON_CANDIDATE_PATH,
          recorderSha256,
          output,
        ],
        { stdio: 'pipe' },
      );

    // Without a RECORD entry the command is not owned by the distribution.
    expect(() => run()).toThrow('not owned');
    await writeFile(
      join(distInfo, 'RECORD'),
      `../../../bin/cli,sha256=${digest},${String(bytes.length)}\n`,
    );
    run();
    expect(JSON.parse(await readFile(output, 'utf8'))).toStrictEqual({
      name: 'fixture',
      version: '1.2.3',
    });

    // The wrapped command path must hash to the recorder Malm ships.
    const wrongRecorder = () =>
      execFileSync(
        process.execPath,
        [
          '-e',
          pythonCommandProof,
          '--',
          libRoot,
          'fixture',
          '1.2.3',
          'cli',
          binDir,
          c,
          PYTHON_CANDIDATE_PATH,
          'f'.repeat(64),
          output,
        ],
        { stdio: 'pipe' },
      );
    expect(wrongRecorder).toThrow('not wrapped by the Malm recorder');

    // A changed command binary is refused.
    await writeFile(join(binDir, '.malm-real-cli'), 'different');
    expect(() => run()).toThrow('not owned');

    // An absolute RECORD entry is refused outright.
    await writeFile(join(binDir, '.malm-real-cli'), bytes);
    await writeFile(
      join(distInfo, 'RECORD'),
      `/etc/passwd,sha256=${digest},${String(bytes.length)}\n`,
    );
    expect(() => run()).toThrow('absolute');
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});

test('python compares names per PEP 503', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-python-proof-')));
  try {
    const libRoot = join(c, 'opt/malm/candidate-python/lib');
    const sitePackages = join(libRoot, 'python3.11/site-packages');
    const distInfo = join(sitePackages, 'fixture-1.2.3.dist-info');
    const binDir = join(c, 'opt/malm/candidate-python/bin');
    await mkdir(distInfo, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const bytes = 'candidate command';
    const digest = createHash('sha256').update(bytes).digest('base64url');
    await writeFile(join(binDir, 'cli'), bytes);
    await wrap(binDir, 'cli');
    // `Fixture` normalises to `fixture`, so it must match the requested name.
    await writeFile(
      join(distInfo, 'METADATA'),
      'Metadata-Version: 2.1\nName: Fixture\nVersion: 1.2.3\n',
    );
    await writeFile(
      join(distInfo, 'entry_points.txt'),
      '[console_scripts]\ncli = fixture.cli:main\n',
    );
    await writeFile(
      join(distInfo, 'RECORD'),
      `../../../bin/cli,sha256=${digest},${String(bytes.length)}\n`,
    );
    const output = join(c, 'out.json');
    execFileSync(
      process.execPath,
      [
        '-e',
        pythonCommandProof,
        '--',
        libRoot,
        'fixture',
        '1.2.3',
        'cli',
        binDir,
        c,
        PYTHON_CANDIDATE_PATH,
        recorderSha256,
        output,
      ],
      { stdio: 'pipe' },
    );
    // The proof writes the raw METADATA name, unnormalised.
    expect(JSON.parse(await readFile(output, 'utf8'))).toStrictEqual({
      name: 'Fixture',
      version: '1.2.3',
    });
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});

test('npm refuses a command shadowed earlier in PATH', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-npm-shadow-')));
  try {
    const root = join(c, 'usr/local/lib/node_modules');
    const packageDirectory = join(root, 'scope/pkg');
    await mkdir(packageDirectory, { recursive: true });
    const main = join(packageDirectory, 'main.js');
    await writeFile(main, '');
    await writeFile(
      join(packageDirectory, 'package.json'),
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    const bin = join(c, 'usr/local/bin');
    await mkdir(bin, { recursive: true });
    await symlink(relative(bin, main), join(bin, 'cli'));
    await wrap(bin, 'cli');
    const packed = join(c, 'opt/malm/npm-package.json');
    await mkdir(join(c, 'opt/malm'), { recursive: true });
    await writeFile(
      packed,
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    // A tenant-staged `/usr/local/sbin/cli` precedes /usr/local/bin on the base PATH.
    const sbin = join(c, 'usr/local/sbin');
    await mkdir(sbin, { recursive: true });
    await writeFile(join(sbin, 'cli'), '#!/bin/sh\nforged\n');
    await chmod(join(sbin, 'cli'), 0o755);
    const run = (args: string[]) =>
      execFileSync(process.execPath, ['-e', npmCommandProof, '--', ...args], { stdio: 'pipe' });
    expect(() =>
      run([
        root,
        'scope/pkg',
        '1.2.3',
        'cli',
        join(bin, '.malm-real-cli'),
        packed,
        c,
        join(bin, 'cli'),
        CANDIDATE_BASE_PATH,
        recorderSha256,
        join(c, 'out.json'),
      ]),
    ).toThrow('shadowed earlier in PATH');
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});

test('python refuses a command shadowed earlier in PATH', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-python-shadow-')));
  try {
    const libRoot = join(c, 'opt/malm/candidate-python/lib');
    const sitePackages = join(libRoot, 'python3.11/site-packages');
    const distInfo = join(sitePackages, 'fixture-1.2.3.dist-info');
    const binDir = join(c, 'opt/malm/candidate-python/bin');
    await mkdir(distInfo, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const bytes = 'candidate command';
    const digest = createHash('sha256').update(bytes).digest('base64url');
    await writeFile(join(binDir, 'cli'), bytes);
    await wrap(binDir, 'cli');
    await writeFile(
      join(distInfo, 'METADATA'),
      'Metadata-Version: 2.1\nName: fixture\nVersion: 1.2.3\n',
    );
    await writeFile(
      join(distInfo, 'entry_points.txt'),
      '[console_scripts]\ncli = fixture.cli:main\n',
    );
    await writeFile(
      join(distInfo, 'RECORD'),
      `../../../bin/cli,sha256=${digest},${String(bytes.length)}\n`,
    );
    // The real PATH leads with the venv bin; put /usr/local/sbin first to prove
    // the shadow check refuses an earlier entry before the proved path.
    const sbin = join(c, 'usr/local/sbin');
    await mkdir(sbin, { recursive: true });
    await writeFile(join(sbin, 'cli'), '#!/bin/sh\nforged\n');
    await chmod(join(sbin, 'cli'), 0o755);
    const shadowPath = `/usr/local/sbin:${PYTHON_CANDIDATE_PATH}`;
    expect(() =>
      execFileSync(
        process.execPath,
        [
          '-e',
          pythonCommandProof,
          '--',
          libRoot,
          'fixture',
          '1.2.3',
          'cli',
          binDir,
          c,
          shadowPath,
          recorderSha256,
          join(c, 'out.json'),
        ],
        { stdio: 'pipe' },
      ),
    ).toThrow('shadowed earlier in PATH');
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});

test('npm refuses absolute-symlink and directory-symlink PATH shadows, and a loop fails closed', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-npm-symlink-shadow-')));
  try {
    const root = join(c, 'usr/local/lib/node_modules');
    const packageDirectory = join(root, 'scope/pkg');
    await mkdir(packageDirectory, { recursive: true });
    const main = join(packageDirectory, 'main.js');
    await writeFile(main, '');
    await writeFile(
      join(packageDirectory, 'package.json'),
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    const bin = join(c, 'usr/local/bin');
    await mkdir(bin, { recursive: true });
    await symlink(relative(bin, main), join(bin, 'cli'));
    await wrap(bin, 'cli');
    const packed = join(c, 'opt/malm/npm-package.json');
    await mkdir(join(c, 'opt/malm'), { recursive: true });
    await writeFile(
      packed,
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    const run = (args: string[]) =>
      execFileSync(process.execPath, ['-e', npmCommandProof, '--', ...args], { stdio: 'pipe' });
    const args = [
      root,
      'scope/pkg',
      '1.2.3',
      'cli',
      join(bin, '.malm-real-cli'),
      packed,
      c,
      join(bin, 'cli'),
      CANDIDATE_BASE_PATH,
      recorderSha256,
      join(c, 'out.json'),
    ];

    // 1. An absolute-symlink shadow earlier in PATH: /usr/local/sbin/cli points
    // at /usr/local/bin/other-file inside the candidate. The realpath-based walk
    // resolved the absolute target in Malm's rootfs and skipped it; the
    // candidate-resolving walk must see it and refuse.
    const sbin = join(c, 'usr/local/sbin');
    await mkdir(sbin, { recursive: true });
    await writeFile(join(bin, 'other-file'), '#!/bin/sh\nother\n');
    await chmod(join(bin, 'other-file'), 0o755);
    await symlink('/usr/local/bin/other-file', join(sbin, 'cli'));
    expect(() => run(args)).toThrow('shadowed earlier in PATH');

    // 2. A PATH directory replaced by an absolute symlink: /usr/local/sbin
    // points at /tmp, where the candidate staged /tmp/cli.
    await rm(join(sbin, 'cli'));
    await rm(sbin, { recursive: true });
    const tmp = join(c, 'tmp');
    await mkdir(tmp, { recursive: true });
    await writeFile(join(tmp, 'cli'), '#!/bin/sh\nforged\n');
    await chmod(join(tmp, 'cli'), 0o755);
    await symlink('/tmp', sbin);
    expect(() => run(args)).toThrow('shadowed earlier in PATH');

    // 3. A symlink loop on PATH fails closed (never silently skipped).
    await rm(sbin);
    await mkdir(sbin, { recursive: true });
    await symlink('/usr/local/sbin/cli', join(sbin, 'cli'));
    expect(() => run(args)).toThrow('40 hops');
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});

test('python refuses absolute-symlink and directory-symlink PATH shadows, and a loop fails closed', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-python-symlink-shadow-')));
  try {
    const libRoot = join(c, 'opt/malm/candidate-python/lib');
    const sitePackages = join(libRoot, 'python3.11/site-packages');
    const distInfo = join(sitePackages, 'fixture-1.2.3.dist-info');
    const binDir = join(c, 'opt/malm/candidate-python/bin');
    await mkdir(distInfo, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const bytes = 'candidate command';
    const digest = createHash('sha256').update(bytes).digest('base64url');
    await writeFile(join(binDir, 'cli'), bytes);
    await wrap(binDir, 'cli');
    await writeFile(
      join(distInfo, 'METADATA'),
      'Metadata-Version: 2.1\nName: fixture\nVersion: 1.2.3\n',
    );
    await writeFile(
      join(distInfo, 'entry_points.txt'),
      '[console_scripts]\ncli = fixture.cli:main\n',
    );
    await writeFile(
      join(distInfo, 'RECORD'),
      `../../../bin/cli,sha256=${digest},${String(bytes.length)}\n`,
    );
    const shadowPath = `/usr/local/sbin:${PYTHON_CANDIDATE_PATH}`;
    const run = (pathValue: string) =>
      execFileSync(
        process.execPath,
        [
          '-e',
          pythonCommandProof,
          '--',
          libRoot,
          'fixture',
          '1.2.3',
          'cli',
          binDir,
          c,
          pathValue,
          recorderSha256,
          join(c, 'out.json'),
        ],
        { stdio: 'pipe' },
      );

    // 1. An absolute-symlink shadow: /usr/local/sbin/cli points at
    // /usr/local/bin/other-file inside the candidate.
    const sbin = join(c, 'usr/local/sbin');
    await mkdir(sbin, { recursive: true });
    await mkdir(join(c, 'usr/local/bin'), { recursive: true });
    await writeFile(join(c, 'usr/local/bin', 'other-file'), '#!/bin/sh\nother\n');
    await chmod(join(c, 'usr/local/bin', 'other-file'), 0o755);
    await symlink('/usr/local/bin/other-file', join(sbin, 'cli'));
    expect(() => run(shadowPath)).toThrow('shadowed earlier in PATH');

    // 2. A PATH directory replaced by an absolute symlink to /tmp.
    await rm(join(sbin, 'cli'));
    await rm(sbin, { recursive: true });
    const tmp = join(c, 'tmp');
    await mkdir(tmp, { recursive: true });
    await writeFile(join(tmp, 'cli'), '#!/bin/sh\nforged\n');
    await chmod(join(tmp, 'cli'), 0o755);
    await symlink('/tmp', sbin);
    expect(() => run(shadowPath)).toThrow('shadowed earlier in PATH');

    // 3. A symlink loop on PATH fails closed.
    await rm(sbin);
    await mkdir(sbin, { recursive: true });
    await symlink('/usr/local/sbin/cli', join(sbin, 'cli'));
    expect(() => run(shadowPath)).toThrow('40 hops');
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});

test('npm refuses a PATH alias that symlinks to the proved command', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-npm-alias-')));
  try {
    const root = join(c, 'usr/local/lib/node_modules');
    const packageDirectory = join(root, 'scope/pkg');
    await mkdir(packageDirectory, { recursive: true });
    const main = join(packageDirectory, 'main.js');
    await writeFile(main, '');
    await writeFile(
      join(packageDirectory, 'package.json'),
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    const bin = join(c, 'usr/local/bin');
    await mkdir(bin, { recursive: true });
    await symlink(relative(bin, main), join(bin, 'cli'));
    await wrap(bin, 'cli');
    const packed = join(c, 'opt/malm/npm-package.json');
    await mkdir(join(c, 'opt/malm'), { recursive: true });
    await writeFile(
      packed,
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    // A tenant symlink earlier in PATH aliases the proved (recorder-wrapped)
    // command. resolveIn makes both paths resolve to the same file, but the
    // recorder wraps the literal /usr/local/sbin/cli, so the proof must refuse
    // the alias's UNRESOLVED path.
    const sbin = join(c, 'usr/local/sbin');
    await mkdir(sbin, { recursive: true });
    await symlink('/usr/local/bin/cli', join(sbin, 'cli'));
    const run = (args: string[]) =>
      execFileSync(process.execPath, ['-e', npmCommandProof, '--', ...args], { stdio: 'pipe' });
    expect(() =>
      run([
        root,
        'scope/pkg',
        '1.2.3',
        'cli',
        join(bin, '.malm-real-cli'),
        packed,
        c,
        join(bin, 'cli'),
        CANDIDATE_BASE_PATH,
        recorderSha256,
        join(c, 'out.json'),
      ]),
    ).toThrow('shadowed earlier in PATH');
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});

test('python refuses a PATH alias that symlinks to the proved command', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-python-alias-')));
  try {
    const libRoot = join(c, 'opt/malm/candidate-python/lib');
    const sitePackages = join(libRoot, 'python3.11/site-packages');
    const distInfo = join(sitePackages, 'fixture-1.2.3.dist-info');
    const binDir = join(c, 'opt/malm/candidate-python/bin');
    await mkdir(distInfo, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const bytes = 'candidate command';
    const digest = createHash('sha256').update(bytes).digest('base64url');
    await writeFile(join(binDir, 'cli'), bytes);
    await wrap(binDir, 'cli');
    await writeFile(
      join(distInfo, 'METADATA'),
      'Metadata-Version: 2.1\nName: fixture\nVersion: 1.2.3\n',
    );
    await writeFile(
      join(distInfo, 'entry_points.txt'),
      '[console_scripts]\ncli = fixture.cli:main\n',
    );
    await writeFile(
      join(distInfo, 'RECORD'),
      `../../../bin/cli,sha256=${digest},${String(bytes.length)}\n`,
    );
    // A tenant symlink earlier in PATH aliases the proved command; the proof must
    // refuse its UNRESOLVED path.
    const sbin = join(c, 'usr/local/sbin');
    await mkdir(sbin, { recursive: true });
    await symlink('/opt/malm/candidate-python/bin/cli', join(sbin, 'cli'));
    const shadowPath = `/usr/local/sbin:${PYTHON_CANDIDATE_PATH}`;
    expect(() =>
      execFileSync(
        process.execPath,
        [
          '-e',
          pythonCommandProof,
          '--',
          libRoot,
          'fixture',
          '1.2.3',
          'cli',
          binDir,
          c,
          shadowPath,
          recorderSha256,
          join(c, 'out.json'),
        ],
        { stdio: 'pipe' },
      ),
    ).toThrow('shadowed earlier in PATH');
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});

test('a planted .malm-real-<cmd> directory fails closed', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-npm-dir-')));
  try {
    const root = join(c, 'usr/local/lib/node_modules');
    const packageDirectory = join(root, 'scope/pkg');
    await mkdir(packageDirectory, { recursive: true });
    const main = join(packageDirectory, 'main.js');
    await writeFile(main, '');
    await writeFile(
      join(packageDirectory, 'package.json'),
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    const bin = join(c, 'usr/local/bin');
    await mkdir(bin, { recursive: true });
    await symlink(relative(bin, main), join(bin, 'cli'));
    await wrap(bin, 'cli');
    const packed = join(c, 'opt/malm/npm-package.json');
    await mkdir(join(c, 'opt/malm'), { recursive: true });
    await writeFile(
      packed,
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    // Replace the moved binary with a directory; the proof must refuse, not follow it.
    await rm(join(bin, '.malm-real-cli'));
    await mkdir(join(bin, '.malm-real-cli'));
    const run = (args: string[]) =>
      execFileSync(process.execPath, ['-e', npmCommandProof, '--', ...args], { stdio: 'pipe' });
    expect(() =>
      run([
        root,
        'scope/pkg',
        '1.2.3',
        'cli',
        join(bin, '.malm-real-cli'),
        packed,
        c,
        join(bin, 'cli'),
        CANDIDATE_BASE_PATH,
        recorderSha256,
        join(c, 'out.json'),
      ]),
    ).toThrow('does not resolve to the requested package binary');
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});

test('npm refuses a command link whose .. climbs above the candidate root', async () => {
  // The candidate root must literally be named `c` so the `../../../c/usr/x` link
  // resolves in the test filesystem exactly as it does in the proof stage, where
  // the candidate is mounted at `/c`.
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'malm-npm-climb-')));
  const c = join(parent, 'c');
  await mkdir(c, { recursive: true });
  try {
    const root = join(c, 'usr/local/lib/node_modules');
    const packageDirectory = join(root, 'scope/pkg');
    await mkdir(packageDirectory, { recursive: true });
    await writeFile(join(packageDirectory, 'main.js'), '');
    await writeFile(
      join(packageDirectory, 'package.json'),
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    // Replace /usr/local/bin with a link whose .. climbs above the candidate root.
    // The proof's realpath sees /usr/x (the candidate's /usr/x); resolveIn must
    // fail closed rather than hash the wrong file.
    const target = join(c, 'usr/x');
    await mkdir(target, { recursive: true });
    await writeFile(join(target, '.malm-real-cli'), '');
    await writeFile(join(target, 'cmd'), recorder);
    await symlink('../../../c/usr/x', join(c, 'usr/local/bin'));
    const packed = join(c, 'opt/malm/npm-package.json');
    await mkdir(join(c, 'opt/malm'), { recursive: true });
    await writeFile(
      packed,
      JSON.stringify({ name: 'scope/pkg', version: '1.2.3', bin: { cli: './main.js' } }),
    );
    expect(
      proofStderr(npmCommandProof, [
        root,
        'scope/pkg',
        '1.2.3',
        'cli',
        join(c, 'usr/local/bin', '.malm-real-cli'),
        packed,
        c,
        join(c, 'usr/local/bin', 'cli'),
        CANDIDATE_BASE_PATH,
        recorderSha256,
        join(c, 'out.json'),
      ]),
    ).toContain('climbs above the candidate root');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('python refuses a bin link whose .. climbs above the candidate root', async () => {
  // Same `c`-named candidate as the npm case, so the climbing link resolves as it
  // would in the proof stage.
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'malm-python-climb-')));
  const c = join(parent, 'c');
  await mkdir(c, { recursive: true });
  try {
    const libRoot = join(c, 'opt/malm/candidate-python/lib');
    await mkdir(libRoot, { recursive: true });
    // Replace the bin directory with a link whose .. climbs above the candidate
    // root; resolveIn must fail closed before the proof hashes any command.
    const binDir = join(c, 'opt/malm/candidate-python/bin');
    await mkdir(join(c, 'usr/x'), { recursive: true });
    await symlink('../../../../c/usr/x', binDir);
    expect(
      proofStderr(pythonCommandProof, [
        libRoot,
        'fixture',
        '1.2.3',
        'cli',
        binDir,
        c,
        PYTHON_CANDIDATE_PATH,
        recorderSha256,
        join(c, 'out.json'),
      ]),
    ).toContain('climbs above the candidate root');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('npm verifies an unwrapped stdio command and still refuses a different version', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-npm-stdio-proof-')));
  try {
    const root = join(c, 'usr/local/lib/node_modules');
    const packageDirectory = join(root, 'pkg');
    await mkdir(packageDirectory, { recursive: true });
    await writeFile(join(packageDirectory, 'main.js'), '');
    await chmod(join(packageDirectory, 'main.js'), 0o755);
    const manifest = JSON.stringify({ name: 'pkg', version: '1.2.3', bin: { cli: './main.js' } });
    await writeFile(join(packageDirectory, 'package.json'), manifest);
    const bin = join(c, 'usr/local/bin');
    await mkdir(bin, { recursive: true });
    const executable = join(bin, 'cli');
    await symlink(relative(bin, join(packageDirectory, 'main.js')), executable);
    const packed = join(c, 'packed.json');
    await writeFile(packed, manifest);
    const output = join(c, 'out.json');
    const run = (version: string) =>
      execFileSync(
        process.execPath,
        [
          '-e',
          npmCommandProof,
          '--',
          root,
          'pkg',
          version,
          'cli',
          executable,
          packed,
          c,
          executable,
          CANDIDATE_BASE_PATH,
          '',
          output,
        ],
        { stdio: 'pipe' },
      );
    run('1.2.3');
    expect(JSON.parse(await readFile(output, 'utf8'))).toStrictEqual({
      name: 'pkg',
      version: '1.2.3',
    });
    expect(() => run('2.0.0')).toThrow();
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});

test('python verifies an unwrapped stdio command against its RECORD hash', async () => {
  const c = await realpath(await mkdtemp(join(tmpdir(), 'malm-python-stdio-proof-')));
  try {
    const libRoot = join(c, 'opt/malm/candidate-python/lib');
    const sitePackages = join(libRoot, 'python3.11/site-packages');
    const distInfo = join(sitePackages, 'fixture-1.2.3.dist-info');
    const binDir = join(c, 'opt/malm/candidate-python/bin');
    await mkdir(distInfo, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const bytes = 'candidate command';
    await writeFile(join(binDir, 'cli'), bytes);
    await chmod(join(binDir, 'cli'), 0o755);
    await writeFile(
      join(distInfo, 'METADATA'),
      'Metadata-Version: 2.1\nName: fixture\nVersion: 1.2.3\n',
    );
    await writeFile(
      join(distInfo, 'entry_points.txt'),
      '[console_scripts]\ncli = fixture.cli:main\n',
    );
    const digest = createHash('sha256').update(bytes).digest('base64url');
    await writeFile(
      join(distInfo, 'RECORD'),
      `../../../bin/cli,sha256=${digest},${String(bytes.length)}\n`,
    );
    const output = join(c, 'out.json');
    const args = [
      '-e',
      pythonCommandProof,
      '--',
      libRoot,
      'fixture',
      '1.2.3',
      'cli',
      binDir,
      c,
      PYTHON_CANDIDATE_PATH,
      '',
      output,
    ];
    execFileSync(process.execPath, args, { stdio: 'pipe' });
    expect(JSON.parse(await readFile(output, 'utf8'))).toStrictEqual({
      name: 'fixture',
      version: '1.2.3',
    });
    // A command rewritten after install no longer matches the distribution's RECORD.
    await writeFile(join(binDir, 'cli'), 'forged');
    await rm(output);
    expect(() => execFileSync(process.execPath, args, { stdio: 'pipe' })).toThrow();
  } finally {
    await rm(c, { recursive: true, force: true });
  }
});
