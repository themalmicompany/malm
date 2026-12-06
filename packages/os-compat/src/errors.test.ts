import { execFile } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { expect, test } from 'vitest';

import { errorCode, exitCode } from './errors.ts';

test('errorCode reads Node system error codes and ignores other values', async () => {
  const missing = await readFile(join(await mkdtemp(join(tmpdir(), 'malm-')), 'absent')).catch(
    (error: unknown) => error,
  );
  expect([
    errorCode(missing),
    errorCode(new Error('plain')),
    errorCode(Object.assign(new Error('numeric'), { code: 1 })),
    errorCode('ENOENT'),
    errorCode(null),
  ]).toStrictEqual(['ENOENT', undefined, undefined, undefined, undefined]);
});

test('exitCode reads a failed child process status and ignores other values', async () => {
  const failed = await promisify(execFile)(process.execPath, ['-e', 'process.exit(3)']).catch(
    (error: unknown) => error,
  );
  expect([
    exitCode(failed),
    exitCode(Object.assign(new Error('errno'), { code: 'ENOENT' })),
    exitCode(undefined),
  ]).toStrictEqual([3, undefined, undefined]);
});
