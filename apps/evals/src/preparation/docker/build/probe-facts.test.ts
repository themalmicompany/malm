import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { probeFactsScript } from './probe-facts.ts';

const probe = (c: string, kind: string, path: string, output: string) =>
  execFileSync(process.execPath, ['-e', probeFactsScript, '--', c, kind, path, output], {
    stdio: 'pipe',
  });

/** Run a file probe and return its stderr (empty on success), for failure assertions. */
const probeStderr = (c: string, kind: string, path: string, output: string): string => {
  try {
    execFileSync(process.execPath, ['-e', probeFactsScript, '--', c, kind, path, output], {
      stdio: 'pipe',
    });
    return '';
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'stderr' in error) {
      return String(error.stderr);
    }
    return String(error);
  }
};

test('reads a regular candidate file as data', () => {
  const c = realpathSync(mkdtempSync(join(tmpdir(), 'malm-probe-facts-')));
  try {
    const path = join(c, 'opt/malm/npm-sha256');
    mkdirSync(join(c, 'opt/malm'), { recursive: true });
    writeFileSync(path, 'abc\n');
    const output = join(c, 'out');
    probe(c, 'cat', path, output);
    expect(readFileSync(output, 'utf8')).toBe('abc\n');
  } finally {
    rmSync(c, { recursive: true, force: true });
  }
});

test('refuses a candidate file probe that is a symlink escaping the read-only mount', () => {
  const c = realpathSync(mkdtempSync(join(tmpdir(), 'malm-probe-facts-')));
  try {
    const escaping = join(c, 'opt/malm/evil');
    mkdirSync(join(c, 'opt/malm'), { recursive: true });
    symlinkSync('/etc/passwd', escaping);
    const output = join(c, 'out');
    expect(() => probe(c, 'cat', escaping, output)).toThrow('outside the candidate');
  } finally {
    rmSync(c, { recursive: true, force: true });
  }
});

test('refuses a candidate file probe whose link climbs above /c', () => {
  // The candidate root must literally be named `c` so the climbing link resolves
  // in the test filesystem exactly as it does in the proof stage (`/c`).
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'malm-probe-facts-climb-')));
  const c = join(parent, 'c');
  mkdirSync(c);
  try {
    // /usr/local/bin is replaced by a link whose .. climbs above the candidate
    // root, mirroring the resolver-split attack. The proof must fail closed
    // rather than hash a different file than the one the candidate would read.
    mkdirSync(join(c, 'usr/local'), { recursive: true });
    const target = join(c, 'usr/x');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'cmd'), 'payload');
    symlinkSync('../../../c/usr/x', join(c, 'usr/local/bin'));
    const output = join(c, 'out');
    expect(probeStderr(c, 'cat', join(c, 'usr/local/bin/cmd'), output)).toContain(
      'climbs above the candidate root',
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('refuses a candidate file probe that is not a regular file', () => {
  const c = realpathSync(mkdtempSync(join(tmpdir(), 'malm-probe-facts-')));
  try {
    const dir = join(c, 'opt/malm/dir');
    mkdirSync(dir, { recursive: true });
    const output = join(c, 'out');
    expect(() => probe(c, 'cat', dir, output)).toThrow('not a regular file');
  } finally {
    rmSync(c, { recursive: true, force: true });
  }
});

test('computes a sha256sum-style digest for a candidate file', () => {
  const c = realpathSync(mkdtempSync(join(tmpdir(), 'malm-probe-facts-')));
  try {
    const path = join(c, 'opt/tool');
    mkdirSync(join(c, 'opt'), { recursive: true });
    writeFileSync(path, 'binary');
    const output = join(c, 'out');
    probe(c, 'sha256sum', path, output);
    const text = readFileSync(output, 'utf8');
    expect(text).toMatch(/^[a-f0-9]{64} {2}/u);
    expect(text.trim().endsWith(path)).toBe(true);
  } finally {
    rmSync(c, { recursive: true, force: true });
  }
});
