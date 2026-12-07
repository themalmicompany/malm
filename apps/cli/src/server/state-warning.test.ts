import { execFile } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

test('the server lock does not print the SQLite ExperimentalWarning', async () => {
  const home = await mkdtemp(join(tmpdir(), 'malm-warning-'));
  // A fresh process: Node emits the warning once per process, so an in-process check proves nothing.
  const { stderr } = await promisify(execFile)(
    process.execPath,
    [
      '--import',
      'tsx',
      '--eval',
      "const { withServerMutationLock } = await import('./src/server/state.ts'); await withServerMutationLock(async () => {});",
    ],
    { cwd: join(import.meta.dirname, '../..'), env: { ...process.env, MALM_HOME: home } },
  );
  expect(stderr).toBe('');
});
