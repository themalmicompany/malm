import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { launchHarbor } from './harbor/launch-harbor.ts';

vi.mock('../runtime-file.ts', () => ({
  evaluationRuntimeFile: () => process.env['MALM_TEST_RUNTIME_FILE'] ?? '',
}));

let root: string;
let previousHome: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'malm-launch-harbor-'));
  previousHome = process.env['MALM_HOME'];
  process.env['MALM_HOME'] = join(root, 'malm-home');
});

afterEach(async () => {
  delete process.env['MALM_TEST_RUNTIME_FILE'];
  if (previousHome === undefined) {
    delete process.env['MALM_HOME'];
  } else {
    process.env['MALM_HOME'] = previousHome;
  }
  await rm(root, { recursive: true, force: true });
});

test('a failed Harbor job keeps its exit code and a redacted stderr tail', async () => {
  const python = join(root, 'malm-home', 'runtime', 'harbor-0.22.0', '.venv', 'bin', 'python');
  await mkdir(join(python, '..'), { recursive: true });
  await writeFile(
    python,
    '#!/bin/sh\nprintf \'KeyError: %s\\n\' "$MALM_FAKE_FAILURE" >&2\nexit 7\n',
    { mode: 0o755 },
  );
  await chmod(python, 0o755);
  process.env['MALM_TEST_RUNTIME_FILE'] = python;
  const workspace = join(root, 'workspace');
  const directory = join(workspace, 'execution');
  await mkdir(directory, { recursive: true });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

  await expect(
    launchHarbor({
      directory,
      workspaceDirectory: workspace,
      environment: { MALM_FAKE_FAILURE: 'trial-secret-sentinel' },
      redactValues: ['trial-secret-sentinel'],
      handleRequest: () => Promise.resolve({}),
      cancelRequests: () => undefined,
    }),
  ).rejects.toThrow('Harbor exited unsuccessfully (harbor job exited 7: KeyError: [redacted]).');

  expect(stderr.mock.calls).toStrictEqual([['harbor job exited 7: KeyError: [redacted]\n']]);
});

test('a completed Harbor job carries no failure detail', async () => {
  const python = join(root, 'malm-home', 'runtime', 'harbor-0.22.0', '.venv', 'bin', 'python');
  await mkdir(join(python, '..'), { recursive: true });
  await writeFile(python, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await chmod(python, 0o755);
  process.env['MALM_TEST_RUNTIME_FILE'] = python;
  const workspace = join(root, 'workspace');
  const directory = join(workspace, 'execution');
  await mkdir(directory, { recursive: true });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

  await expect(
    launchHarbor({
      directory,
      workspaceDirectory: workspace,
      environment: {},
      handleRequest: () => Promise.resolve({}),
      cancelRequests: () => undefined,
    }),
  ).resolves.toBe('completed');

  expect(stderr.mock.calls).toStrictEqual([]);
});
