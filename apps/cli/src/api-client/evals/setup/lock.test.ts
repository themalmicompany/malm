import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as FsPromises from 'node:fs/promises';
import { CliError } from '../../../errors.ts';
import { evalLockSchema } from './setup.schema.ts';
import { prepareLockDirectory, withEvaluationLock } from './lock.ts';

/**
 * Records every guard path a removal call targets, so a test can prove that a
 * guard created by another process is never removed.
 */
const guardIo = vi.hoisted((): { removed: string[] } => ({ removed: [] }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rm: async (
      path: Parameters<typeof actual.rm>[0],
      options?: Parameters<typeof actual.rm>[1],
    ) => {
      guardIo.removed.push(String(path));
      return actual.rm(path, options);
    },
    unlink: async (path: Parameters<typeof actual.unlink>[0]) => {
      guardIo.removed.push(String(path));
      return actual.unlink(path);
    },
  };
});

let directory: string | undefined;
afterEach(async () => {
  vi.useRealTimers();
  if (directory) {
    await rm(directory, { recursive: true, force: true });
    directory = undefined;
  }
  guardIo.removed = [];
});

/** Creates `.malm/` and returns the committed lock path inside it. */
const lockDirectory = async () => {
  directory = await mkdtemp(join(tmpdir(), 'malm-lock-'));
  await mkdir(join(directory, '.malm'), { recursive: true });
  return join(directory, '.malm', 'eval.lock.json');
};

/** One complete lock entry, so the test reads the file through the real schema. */
const lockEntry = (config: string, evaluationId: string) => ({
  origin: 'https://api.malmhq.com',
  organization_id: '11111111-1111-4111-8111-111111111111',
  config,
  evaluation_id: evaluationId,
  revision: 1,
  config_sha256: 'a'.repeat(64),
  input_reference: {
    key: 'sealed/inputs',
    sha256: 'b'.repeat(64),
    bytes: 100,
    revision: 1,
  },
  files: [],
  connections: {},
  observations: {},
});

const readEntries = async (lock: string) => {
  const body = await readFile(lock, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  return body === null ? [] : evalLockSchema.parse(JSON.parse(body)).entries;
};

/**
 * Appends one configuration's entry under the guard, like setup does. The delay
 * widens the read-modify-write window: without the guard the second writer
 * would save a lock read before the first entry existed and drop it.
 */
const recordEntry = (lock: string, entry: ReturnType<typeof lockEntry>) =>
  withEvaluationLock(lock, async () => {
    const entries = await readEntries(lock);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const body = JSON.stringify({ schema_version: 1, entries: [...entries, entry] });
    await writeFile(lock, body);
  });

const guardOf = (lock: string) => `${lock}.lock`;

test('two concurrent writers keep the entry for each configuration', async () => {
  const lock = await lockDirectory();
  const entries = [
    lockEntry('a.json', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
    lockEntry('b.json', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
  ];
  await Promise.all(entries.map((entry) => recordEntry(lock, entry)));
  const stored = await readEntries(lock);
  expect(
    Object.fromEntries(stored.map((entry) => [entry.config, entry.evaluation_id])),
  ).toStrictEqual({
    'a.json': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'b.json': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  });
});

test('a guard that never goes away fails with a locked error naming it', async () => {
  const lock = await lockDirectory();
  const guard = guardOf(lock);
  await writeFile(guard, '');
  const action = vi.fn(() => Promise.resolve());
  vi.useFakeTimers();
  const progress = { settled: false };
  const outcome = withEvaluationLock(lock, action).then(
    () => {
      progress.settled = true;
      return null;
    },
    (error: unknown) => {
      progress.settled = true;
      return error;
    },
  );
  // Step the mocked clock past the wait so the retry loop reaches its deadline.
  for (let step = 0; step < 800 && !progress.settled; step++) {
    await vi.advanceTimersByTimeAsync(25);
  }
  const failure = await outcome;
  expect(action).not.toHaveBeenCalled();
  if (!(failure instanceof CliError)) {
    throw new Error('the held guard must fail with a setup error');
  }
  expect(failure.code).toBe('SETUP_LOCKED');
  expect(failure.hint).toContain(guard);
  expect(failure.hint).toMatch(/the guard is \d+ seconds old\.$/u);
  // The waiting process reports the guard instead of deleting another's guard.
  expect(guardIo.removed).not.toContain(guard);
});

test('a guard this process created is removed after the write', async () => {
  const lock = await lockDirectory();
  await withEvaluationLock(lock, async () => {
    expect(guardIo.removed).not.toContain(guardOf(lock));
    await writeFile(lock, JSON.stringify({ schema_version: 1, entries: [] }));
  });
  expect(guardIo.removed).toContain(guardOf(lock));
});

test('the local-only ignore list covers the write guard', async () => {
  directory = await mkdtemp(join(tmpdir(), 'malm-lock-'));
  await prepareLockDirectory(directory);
  const patterns = (await readFile(join(directory, '.malm', '.gitignore'), 'utf8'))
    .split(/\r?\n/u)
    .filter(Boolean);
  const matches = (pattern: string, name: string) =>
    new RegExp(
      `^${pattern
        .split('*')
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&'))
        .join('.*')}$`,
      'u',
    ).test(name);
  expect(patterns.some((pattern) => matches(pattern, 'eval.lock.json.lock'))).toBe(true);
  expect(patterns.some((pattern) => pattern.includes('.stale'))).toBe(false);
});
