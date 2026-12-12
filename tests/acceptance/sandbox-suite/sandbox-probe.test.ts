import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vitest';

import { keyProbeScript } from './sandbox-probe.ts';

const digestOf = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

const runProbe = (digest: string, root: string): string =>
  execFileSync('sh', ['-c', keyProbeScript, 'malm-probe', digest, root], {
    encoding: 'utf8',
  }).trim();

const withEnviron = async (
  contents: readonly string[],
  action: (root: string) => void | Promise<void>,
) => {
  const root = await mkdtemp(join(tmpdir(), 'sandbox-suite-probe-'));
  try {
    await mkdir(join(root, '4242'));
    await writeFile(join(root, '4242', 'environ'), Buffer.from(contents.join('\0') + '\0'));
    await action(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test('the probe finds a delivered key value and prints only the verdict', async () => {
  await withEnviron(['PATH=/bin', 'MODEL_KEY=s3cret'], (root) => {
    expect(runProbe(digestOf('s3cret'), root)).toBe('found');
    expect(runProbe(digestOf('other'), root)).toBe('clear');
  });
});

test('the probe keeps globbing off while splitting values', async () => {
  await withEnviron(['PATH=/bin', 'PATTERN=*.ts', 'MODEL_KEY=s3cret'], (root) => {
    expect(runProbe(digestOf('s3cret'), root)).toBe('found');
    expect(runProbe(digestOf('*.ts'), root)).toBe('found');
  });
});

test('the probe reports clear when no process carries the value', async () => {
  await withEnviron(['PATH=/bin'], (root) => {
    expect(runProbe(digestOf('s3cret'), root)).toBe('clear');
  });
});

test('the probe fails rather than reporting clear when it can read no environment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sandbox-suite-probe-'));
  try {
    const result = spawnSync('sh', ['-c', keyProbeScript, 'malm-probe', digestOf('x'), root], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(3);
    expect(result.stdout.trim()).toBe('no-environ');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
