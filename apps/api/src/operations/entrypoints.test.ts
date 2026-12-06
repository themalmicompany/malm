import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, onTestFinished, test } from 'vitest';

test.skipIf(process.platform === 'win32').each([
  ['../database/migrate.ts', [], 'MIGRATION_DATABASE_URL is required'],
  ['./readiness.ts', ['invalid-mode'], ''],
])(
  'command %s executes through a symlink and fails closed without configuration',
  async (path, args, message) => {
    const directory = await mkdtemp(join(tmpdir(), 'malm-command-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const entry = join(directory, 'command.ts');
    await symlink(fileURLToPath(new URL(path, import.meta.url)), entry);
    const env = { ...process.env };
    delete env['MIGRATION_DATABASE_URL'];
    const failure: unknown = await promisify(execFile)(
      process.execPath,
      ['--experimental-strip-types', entry, ...args],
      {
        env,
        timeout: 5000,
      },
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 1 });
    expect(failure).toHaveProperty('stderr', expect.stringContaining(message));
  },
);
